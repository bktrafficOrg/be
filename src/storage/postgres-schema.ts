import { escapeIdentifier } from 'pg';
import type { PoolClient } from 'pg';
import {
  migrateBillingReconciliation,
  migrateNodeDataSharing,
  migrateRelational,
  migrateTrafficModels,
} from './relational-migration.js';

const collections = [
  'users',
  'refresh_sessions',
  'agents',
  'nodes',
  'topology_locks',
  'quota_orders',
  'audit_logs',
  'agent_commands',
  'node_submissions',
  'node_observations',
  'fl_servers',
  'fl_round_history',
  'fl_config_audit_logs',
  'client',
] as const;

export const applicationCollections = new Set<string>(collections);

export function tableName(name: string) {
  if (!applicationCollections.has(name)) {
    throw new Error(`Unknown PostgreSQL collection: ${name}`);
  }
  return escapeIdentifier(name);
}

export async function createSchema(client: PoolClient, relational = true) {
  // Concurrent app instances and the importer share this lock while applying DDL.
  await client.query('SELECT pg_advisory_xact_lock(29831, 1)');
  await client.query(`
    CREATE TABLE IF NOT EXISTS bktraffic_schema (
      version integer PRIMARY KEY
    )
  `);
  const { rows } = await client.query<{ version: number }>(
    'SELECT version FROM bktraffic_schema',
  );
  if (rows.some(({ version }) => version === 7)) {
    if (!relational) throw new Error('Legacy import requires a fresh PostgreSQL schema');
    if (!rows.some(({ version }) => version === 8))
      await migrateNodeDataSharing(client);
    if (!rows.some(({ version }) => version === 9))
      await migrateTrafficModels(client);
    if (!rows.some(({ version }) => version === 10))
      await migrateBillingReconciliation(client);
    return;
  }
  if (!rows.some(({ version }) => version === 1))
    await createInitialSchema(client);
  if (!rows.some(({ version }) => version === 5)) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS quota_orders (
        id text COLLATE "C" PRIMARY KEY,
        document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object')
      );
      ALTER SEQUENCE IF EXISTS subscription_payment_order_code RENAME TO quota_payment_order_code;
      CREATE SEQUENCE IF NOT EXISTS quota_payment_order_code
        START WITH 140737488355328 MAXVALUE 9007199254740991;
      CREATE UNIQUE INDEX quota_orders_order_code ON quota_orders ((document->'orderCode'));
      CREATE INDEX quota_orders_user_history ON quota_orders ((document->'userId'), (document->'orderCode') DESC);
      CREATE INDEX quota_orders_pending_user ON quota_orders ((document->'userId'))
        WHERE document->'status' = '"PENDING_PAYMENT"'::jsonb;
      CREATE INDEX quota_orders_pending_expiry ON quota_orders ((document->'expiresAt'), (document->'orderCode'))
        WHERE document->'status' = '"PENDING_PAYMENT"'::jsonb;

      ALTER TABLE IF EXISTS subscriptions RENAME TO legacy_subscriptions;
    `);
    await client.query('INSERT INTO bktraffic_schema (version) VALUES (5)');
  }
  if (!rows.some(({ version }) => version === 6)) {
    await migrateAgentQuota(client);
    await client.query('INSERT INTO bktraffic_schema (version) VALUES (6)');
  }
  if (relational) await migrateRelational(client);
}

export async function migrateAgentQuota(client: PoolClient) {
  await client.query(`
    UPDATE users
    SET document = (document - ARRAY['maxAgentsAllowed', 'freeTierRequestedAt', 'plan', 'tier'])
      || jsonb_build_object('agentQuota', COALESCE(
        NULLIF(document->'agentQuota', 'null'::jsonb),
        to_jsonb((document #>> '{maxAgentsAllowed,$numberLong}')::bigint),
        NULLIF(document->'maxAgentsAllowed', 'null'::jsonb), '1'::jsonb))
    WHERE NOT document ? 'agentQuota' OR document->'agentQuota' = 'null'::jsonb
      OR document ?| ARRAY['maxAgentsAllowed', 'freeTierRequestedAt', 'plan', 'tier'];

    UPDATE agents SET document = document - 'privateByPlanQuota'
    WHERE document ? 'privateByPlanQuota';
  `);

  const [{ hasLegacyTable }] = (
    await client.query<{ hasLegacyTable: boolean }>(
      `SELECT to_regclass('legacy_subscriptions') IS NOT NULL AS "hasLegacyTable"`,
    )
  ).rows;
  // Match older checkout records by their original ID and provider order code.
  const legacyTable = hasLegacyTable
    ? 'legacy_subscriptions'
    : "(SELECT document FROM mongo_archive WHERE collection = 'subscriptions')";
  const source = `(
    SELECT document, COALESCE(
      (document #>> '{paymentOrderCode,$numberLong}')::bigint,
      (document->>'paymentOrderCode')::bigint
    ) AS order_code
    FROM ${legacyTable} legacy
  )`;
  await client.query(`
    WITH archived_orders AS (
      DELETE FROM quota_orders q USING ${source} legacy
      WHERE q.document->>'status' = 'PENDING_PAYMENT'
        AND q.document->'_id' = legacy.document->'_id'
        AND q.document->'orderCode' = to_jsonb(legacy.order_code)
      RETURNING q.id, q.document
    )
    INSERT INTO mongo_archive (collection, id, document)
    SELECT 'quota_orders_from_legacy_checkouts', id, document
    FROM archived_orders
    ON CONFLICT DO NOTHING;
  `);
  // Keep newly generated codes above any imported payOS order code.
  await client.query(`
    WITH latest AS (
      SELECT GREATEST(
        (SELECT max((document->>'orderCode')::bigint) FROM quota_orders),
        (SELECT max(order_code) FROM ${source} legacy)
      ) AS code
    )
    SELECT setval('quota_payment_order_code', latest.code, true)
    FROM latest, quota_payment_order_code seq
    WHERE latest.code >= seq.last_value;
  `);
}

async function createInitialSchema(client: PoolClient) {
  for (const name of collections) {
    await client.query(`
      CREATE TABLE ${tableName(name)} (
        id text COLLATE "C" PRIMARY KEY,
        document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object')
      )
    `);
  }

  await client.query(`
    CREATE TABLE mongo_archive (
      collection text NOT NULL,
      id text NOT NULL,
      document jsonb NOT NULL,
      PRIMARY KEY (collection, id)
    );

    CREATE UNIQUE INDEX users_email_unique ON users ((document->'email'));
    CREATE UNIQUE INDEX users_google_subject_unique ON users ((document->'googleSubject'))
      WHERE document ? 'googleSubject';
    CREATE UNIQUE INDEX users_password_reset_digest_unique ON users ((document->'passwordResetDigest'))
      WHERE document ? 'passwordResetDigest';
    CREATE UNIQUE INDEX sessions_token_digest_unique ON refresh_sessions ((document->'tokenDigest'));
    CREATE INDEX sessions_user ON refresh_sessions ((document->'userId'));
    CREATE INDEX sessions_expiry ON refresh_sessions ((document->'expiresAt'));
    CREATE INDEX agents_owner_status ON agents ((document->'ownerId'), (document->'status'));
    CREATE INDEX agents_managed_nodes ON agents USING gin ((document->'managedNodes'));
    CREATE INDEX nodes_h3_cells ON nodes USING gin ((document->'h3Cells'));
    CREATE INDEX commands_agent_status_expiry ON agent_commands
      ((document->'agentId'), (document->'status'), (document->'expiresAt'));
    CREATE UNIQUE INDEX submissions_identity ON node_submissions
      ((document->'agentId'), (document->'nodeId'), (document->'timestamp'), (document->'generatedAt'))
      WHERE document->'speedRatio' >= '0'::jsonb;
    CREATE INDEX submissions_forecast ON node_submissions
      ((document->'nodeId'), (document->'timestamp'), (document->'agentId'), (document->'generatedAt') DESC);
    CREATE INDEX submissions_expiry ON node_submissions ((document->'createdAt'));
    CREATE UNIQUE INDEX observations_identity ON node_observations
      ((document->'nodeId'), (document->'bucketStart'), (document->'agentId'));
    CREATE INDEX observations_expiry ON node_observations ((document->'validUntil'));
    CREATE INDEX fl_round_history_server_time ON fl_round_history
      ((document->'serverId'), (document->'timestamp') DESC, id DESC);
    CREATE INDEX fl_config_audit_server_time ON fl_config_audit_logs
      ((document->'serverId'), (document->'timestamp') DESC, id DESC);

    INSERT INTO bktraffic_schema (version) VALUES (1)
  `);
}
