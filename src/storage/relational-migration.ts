import { readFileSync } from 'node:fs';
import { escapeIdentifier, type PoolClient } from 'pg';
import { decode, json, rowId, type Document } from './postgres-document.js';
import { hydrate, selectColumns, writeRelational } from './relational-model.js';

const order = [
  'users',
  'refresh_sessions',
  'nodes',
  'agents',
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
const children = [
  'agent_nodes',
  'node_h3_cells',
  'agent_node_aliases',
  'agent_connections',
  'fl_server_agent_access',
  'agent_local_training',
];
const sql = (name: string) =>
  readFileSync(new URL(`./migrations/${name}`, import.meta.url), 'utf8');
const q = escapeIdentifier;

export async function inventoryLegacy(client: PoolClient) {
  const summary: Record<
    string,
    { rows: string; fields: Record<string, Record<string, string>> }
  > = {};
  for (const name of [...order, 'mongo_archive']) {
    const {
      rows: [count],
    } = await client.query<{ count: string }>(
      `SELECT count(*) FROM ${q(name)}`,
    );
    const { rows } = await client.query<{
      field: string;
      type: string;
      count: string;
    }>(`
      SELECT field, CASE
        WHEN jsonb_typeof(value) = 'object' AND value ? '$date' THEN 'extended-date'
        WHEN jsonb_typeof(value) = 'object' AND value ? '$oid' THEN 'extended-object-id'
        WHEN jsonb_typeof(value) = 'object' AND value ? '$numberLong' THEN 'extended-bigint'
        WHEN jsonb_typeof(value) = 'object' AND value ? '$binary' THEN 'extended-binary'
        ELSE jsonb_typeof(value) END AS type, count(*)
      FROM ${q(name)} CROSS JOIN LATERAL jsonb_each(
        CASE WHEN jsonb_typeof(document)='object' THEN document ELSE '{}'::jsonb END
      ) AS field_values(field,value) GROUP BY 1,2 ORDER BY 1,2
    `);
    const fields: (typeof summary)[string]['fields'] = Object.create(null);
    for (const { field, type, count } of rows)
      (fields[field] ??= Object.create(null))[type] = count;
    summary[name] = { rows: count.count, fields };
  }
  return summary;
}

async function* batches<T>(client: PoolClient, statement: string) {
  let after: string | null = null;
  for (;;) {
    const rows: ({ id: string } & T)[] = (
      await client.query<{ id: string } & T>(
        `${statement} WHERE ($1::text IS NULL OR t.id::text > $1 COLLATE "C") ORDER BY t.id::text COLLATE "C" LIMIT 250`,
        [after],
      )
    ).rows;
    if (!rows.length) break;
    yield rows;
    after = rows.at(-1)!.id;
  }
}

export async function migrateRelational(client: PoolClient) {
  // This command is run with writers stopped. The locks also protect the snapshot.
  await client.query(
    `LOCK TABLE ${[...order, 'mongo_archive'].map(q).join(', ')} IN ACCESS EXCLUSIVE MODE`,
  );
  const inventory = await inventoryLegacy(client);
  const checks = [
    ['refresh_sessions', 'userId', 'users'],
    ['agents', 'ownerId', 'users'],
    ['agent_commands', 'agentId', 'agents'],
  ] as const;
  for (const [source, field, target] of checks) {
    const {
      rows: [result],
    } = await client.query<{ count: string }>(
      `
      SELECT count(*) FROM ${q(source)} s LEFT JOIN ${q(target)} t ON t.id=s.document->>$1
      WHERE s.document->>$1 IS NOT NULL AND t.id IS NULL`,
      [field],
    );
    if (result.count !== '0')
      throw new Error(
        `${source}.${field} has ${result.count} orphan references`,
      );
  }
  const { rows: [assignments] } = await client.query<{ count: string }>(`
    SELECT count(*) FROM agents a
    CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(NULLIF(a.document->'managedNodes','null'::jsonb),'[]'::jsonb)) AS m(node_id)
    LEFT JOIN nodes n ON n.id=m.node_id WHERE n.id IS NULL
  `);
  if (assignments.count !== '0')
    throw new Error(`agents.managedNodes has ${assignments.count} orphan references`);
  await client.query(sql('007-relational.sql'));
  for (const name of order) {
    await client.query(
      `ALTER TABLE ${q(name)} RENAME TO ${q(`legacy_v6_${name}`)}`,
    );
    await client.query(`ALTER TABLE ${q(`v7_${name}`)} RENAME TO ${q(name)}`);
  }
  await migrateTrafficModels(client);
  await client.query(
    'CREATE TABLE relational_v7_inventory (name text PRIMARY KEY, row_count bigint NOT NULL, field_types jsonb NOT NULL)',
  );
  for (const [name, { rows, fields }] of Object.entries(inventory)) {
    await client.query(
      'INSERT INTO relational_v7_inventory VALUES ($1,$2,$3)',
      [name, rows, JSON.stringify(fields)],
    );
  }
  for (const name of order) {
    for await (const rows of batches<{ document: unknown }>(
      client,
      `SELECT id,document FROM ${q(`legacy_v6_${name}`)} t`,
    )) {
      for (const row of rows) {
        try {
          const data = decode<Document>(row.document);
          if (rowId(data._id) !== row.id)
            throw new Error('Stored ID differs from the row ID');
          if (name === 'users') {
            data.role ??= 'USER';
            data.status ??= 'ACTIVE';
            data.authVersion ??= 0;
          }
          if (name === 'agents') {
            data.status ??=
              data.ownerId && data.apiKeyHash ? 'ONLINE' : 'REVOKED';
            // A stale monitoring key may be left behind by historical imports.
            // The legacy snapshot preserves these out-of-scope measurements.
          }
          await writeRelational(
            (query, args) => client.query(query, args),
            name,
            row.id,
            data,
          );
        } catch (error) {
          throw new Error(`Cannot convert row ${row.id} in ${name}`, {
            cause: error,
          });
        }
      }
    }
    const {
      rows: [after],
    } = await client.query<{ count: string }>(
      `SELECT count(*) FROM ${q(name)}`,
    );
    if (after.count !== inventory[name].rows)
      throw new Error(`Row count changed during ${name} migration`);
  }
  await client.query(sql('007-relational-constraints.sql'));
  await client.query('INSERT INTO bktraffic_schema (version) VALUES (7)');
  await migrateNodeDataSharing(client);
  await migrateBillingReconciliation(client);
}

export async function migrateNodeDataSharing(client: PoolClient) {
  await client.query(`
    ALTER TABLE agents ADD COLUMN IF NOT EXISTS "shareNodeData" boolean;
    UPDATE agents SET "shareNodeData" = "flMode" IS DISTINCT FROM 'PRIVATE'
    WHERE "shareNodeData" IS NULL;
    INSERT INTO bktraffic_schema (version) VALUES (8);
  `);
}

export async function migrateTrafficModels(client: PoolClient) {
  await client.query(`
    ALTER TABLE agents ADD COLUMN "modelId" text CHECK ("modelId" IN ('lstm-v1', 'gcn-lstm-v2'));
    ALTER TABLE node_submissions
      ADD COLUMN "modelId" text CHECK ("modelId" IN ('lstm-v1', 'gcn-lstm-v2')),
      ADD COLUMN "originAt" timestamptz;
    DO $$
    DECLARE old_constraint record;
    BEGIN
      FOR old_constraint IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'node_observations'::regclass
          AND contype IN ('u', 'c') AND pg_get_constraintdef(oid) LIKE '%bucketStart%'
      LOOP
        EXECUTE format('ALTER TABLE node_observations DROP CONSTRAINT %I', old_constraint.conname);
      END LOOP;
    END $$;
    ALTER TABLE node_observations
      ADD UNIQUE ("nodeId", "bucketStart", "validUntil", "agentId"),
      ADD CHECK ("validUntil" - "bucketStart" IN (interval '5 minutes', interval '15 minutes'));
    CREATE INDEX submissions_by_model ON node_submissions ("nodeId", "timestamp", "modelId", "agentId");
    INSERT INTO bktraffic_schema (version) VALUES (9);
  `);
}

export async function migrateBillingReconciliation(client: PoolClient) {
  await client.query(`
    ALTER TABLE quota_orders
      ADD COLUMN "nextReconcileAt" timestamptz,
      ADD COLUMN "reconcileAttempts" integer NOT NULL DEFAULT 0;
    CREATE INDEX quota_orders_reconcile_due ON quota_orders
      ((COALESCE("nextReconcileAt", "expiresAt")), "orderCode")
      WHERE status = 'PENDING_PAYMENT';
    INSERT INTO bktraffic_schema (version) VALUES (10);
  `);
}

export async function rollbackRelational(client: PoolClient) {
  await client.query('SELECT pg_advisory_xact_lock(29831, 1)');
  const { rowCount } = await client.query(
    'SELECT 1 FROM bktraffic_schema WHERE version=7',
  );
  if (!rowCount) throw new Error('Schema v7 is required for rollback');
  await client.query(sql('007-relational-rollback.sql'));
  // Refresh the archived tables from current rows, keeping only extra fields
  // from the original image. Updates and deletions made under v7 survive rollback.
  for (const name of order) {
    const shadow = q(`rollback_v7_${name}`);
    await client.query(
      `CREATE TABLE ${shadow} (id text COLLATE "C" PRIMARY KEY, document jsonb NOT NULL)`,
    );
    for await (const rows of batches<Document>(
      client,
      `SELECT ${selectColumns(name)} FROM ${q(name)} t`,
    )) {
      for (const row of rows) {
        const data = hydrate(name, row);
        const {
          rows: [original],
        } = await client.query<{ document: unknown }>(
          `SELECT document FROM ${q(`legacy_v6_${name}`)} WHERE id=$1`,
          [row.id],
        );
        // A current null is also a deliberate change. Only carry unmapped keys.
        const typedFields = new Set([
          ...Object.keys(row),
          ...Object.keys(data),
          ...relationalFieldsForRollback(name),
        ]);
        const extras = original
          ? Object.fromEntries(
              Object.entries(decode<Document>(original.document)).filter(
                ([key]) => !typedFields.has(key),
              ),
            )
          : {};
        if (name === 'node_submissions' && original)
          data._id = decode<Document>(original.document)._id;
        await client.query(`INSERT INTO ${shadow} VALUES ($1,$2)`, [
          row.id,
          json({ ...extras, ...data }),
        ]);
      }
    }
    await client.query(`TRUNCATE ${q(`legacy_v6_${name}`)}`);
    await client.query(
      `INSERT INTO ${q(`legacy_v6_${name}`)} SELECT * FROM ${shadow}`,
    );
    await client.query(`DROP TABLE ${shadow}`);
  }
  await client.query(`DROP TABLE ${children.map(q).join(', ')}`);
  await client.query(`DROP TABLE ${[...order].reverse().map(q).join(', ')}`);
  for (const name of order)
    await client.query(
      `ALTER TABLE ${q(`legacy_v6_${name}`)} RENAME TO ${q(name)}`,
    );
  await client.query(
    'DROP TABLE relational_v7_inventory; DELETE FROM bktraffic_schema WHERE version IN (7, 8, 9, 10)',
  );
}

function relationalFieldsForRollback(name: string) {
  return name === 'agents'
    ? [
        'localTraining',
        'latestTrainingMetrics',
        'localTrainingHistory',
        'draftCoverage',
        'draftFreeFlowSpeeds',
      ]
    : name === 'fl_servers'
      ? ['config']
      : [];
}
