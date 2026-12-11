import { escapeIdentifier } from 'pg';
import type { PoolClient } from 'pg';

const collections = [
  'users',
  'refresh_sessions',
  'agents',
  'nodes',
  'topology_locks',
  'subscriptions',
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

export async function createSchema(client: PoolClient) {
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
  if (!rows.some(({ version }) => version === 1))
    await createInitialSchema(client);
  if (rows.some(({ version }) => version === 2)) return;

  // Earlier checkout code allocated random order codes below 2^47.
  await client.query(`
    CREATE SEQUENCE subscription_payment_order_code
      START WITH 140737488355328 MAXVALUE 9007199254740991;
    INSERT INTO bktraffic_schema (version) VALUES (2);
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
    CREATE UNIQUE INDEX subscriptions_active_user ON subscriptions ((document->'userId'))
      WHERE document->'status' = '"ACTIVE"'::jsonb;
    CREATE UNIQUE INDEX subscriptions_pending_user ON subscriptions ((document->'userId'))
      WHERE document->'status' = '"PENDING"'::jsonb;
    CREATE UNIQUE INDEX subscriptions_order_code ON subscriptions ((document->'paymentOrderCode'))
      WHERE document ? 'paymentOrderCode';
    CREATE INDEX subscriptions_user ON subscriptions ((document->'userId'), id);
    CREATE INDEX subscriptions_status_user ON subscriptions ((document->'status'), (document->'userId'));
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
