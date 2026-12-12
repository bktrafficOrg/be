import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { mongo } from 'mongoose';
import type { PoolClient } from 'pg';
import { parseApplicationConfig } from '../../config/application.config.js';
import { json, rowId } from '../../storage/postgres-document.js';
import {
  applicationCollections,
  migrateAgentQuota,
  tableName,
} from '../../storage/postgres-schema.js';
import { migrateRelational } from '../../storage/relational-migration.js';
import { PostgresStorage } from '../../storage/postgres-storage.js';

const batchSize = 500;

async function insertBatch(
  client: PoolClient,
  collection: string,
  documents: mongo.Document[],
) {
  const live = applicationCollections.has(collection);
  const ids = documents.map(({ _id }) => (live ? rowId(_id) : json(_id)));
  const data = documents.map(json);
  if (live) {
    await client.query(
      `
      INSERT INTO ${tableName(collection)} (id, document)
      SELECT id, document FROM unnest($1::text[], $2::jsonb[]) AS batch(id, document)
    `,
      [ids, data],
    );
  } else {
    await client.query(
      `
      INSERT INTO mongo_archive (collection, id, document)
      SELECT $1, id, document FROM unnest($2::text[], $3::jsonb[]) AS batch(id, document)
    `,
      [collection, ids, data],
    );
  }
}

export async function migratePostgres(
  source: mongo.Db,
  destination: PostgresStorage,
) {
  const collections = await source
    .listCollections({ type: 'collection' }, { nameOnly: true })
    .toArray();
  if (collections.length === 0)
    throw new Error(
      'The MongoDB source contains no collections. Verify MONGODB_URI.',
    );
  const tables = [
    ...Array.from(applicationCollections, tableName),
    'mongo_archive',
  ];
  // Use one source snapshot so concurrent MongoDB TTL deletes cannot affect counts
  // or remove references between collection reads.
  const snapshot = source.client.startSession({ snapshot: true });
  try {
    return await destination.transaction(async (client) => {
      await client.query(
        `LOCK TABLE ${tables.join(', ')} IN ACCESS EXCLUSIVE MODE`,
      );
      for (const table of tables) {
        const { rowCount } = await client.query(
          `SELECT 1 FROM ${table} LIMIT 1`,
        );
        if (rowCount)
          throw new Error('The PostgreSQL destination must be empty.');
      }
      const counts: Record<string, number> = {};
      for (const { name } of collections) {
        if (name.startsWith('system.')) continue;
        const collection = source.collection(name);
        let batch: mongo.Document[] = [];
        let copied = 0;
        const cursor = collection.find(
          {},
          { session: snapshot, batchSize, promoteLongs: false },
        );
        for await (const document of cursor) {
          batch.push(document);
          if (batch.length < batchSize) continue;
          await insertBatch(client, name, batch);
          copied += batch.length;
          batch = [];
        }
        if (batch.length) {
          await insertBatch(client, name, batch);
          copied += batch.length;
        }
        const sourceCount = await collection.countDocuments(
          {},
          { session: snapshot },
        );
        const live = applicationCollections.has(name);
        const {
          rows: [row],
        } = await client.query<{ count: string }>(
          live
            ? `SELECT count(*) FROM ${tableName(name)}`
            : 'SELECT count(*) FROM mongo_archive WHERE collection = $1',
          live ? [] : [name],
        );
        if (copied !== sourceCount || Number(row.count) !== sourceCount) {
          throw new Error(`Count mismatch for MongoDB collection ${name}.`);
        }
        counts[name] = copied;
      }
      if (!Object.values(counts).some(Boolean))
        throw new Error('The MongoDB source contains no documents.');
      await migrateAgentQuota(client);
      await migrateRelational(client);
      return counts;
    }, false);
  } finally {
    await snapshot.endSession();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (existsSync('.env')) process.loadEnvFile();
  if (!process.env.MONGODB_URI || !process.env.POSTGRES_URL) {
    throw new Error(
      'Set MONGODB_URI and POSTGRES_URL explicitly before importing.',
    );
  }
  const config = parseApplicationConfig(process.env);
  const source = new mongo.MongoClient(config.mongo.uri, {
    serverSelectionTimeoutMS: config.mongo.timeoutMs,
  });
  const destination = new PostgresStorage(config.postgres);
  try {
    await source.connect();
    await destination.initialize(false);
    const counts = await migratePostgres(source.db(), destination);
    console.table(counts);
  } finally {
    await Promise.all([source.close(), destination.close()]);
  }
}
