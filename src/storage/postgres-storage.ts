import { isDeepStrictEqual } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { mongo, Mongoose, type Connection } from 'mongoose';
import {
  escapeIdentifier,
  Pool,
  type PoolClient,
  type QueryResultRow,
} from 'pg';
import {
  applyUpdate,
  isDocument,
  project,
  rowId,
  type Document,
} from './postgres-document.js';
import {
  applicationCollections,
  createSchema,
  tableName,
} from './postgres-schema.js';
import { hydrate, RelationalPredicate, selectColumns, writeRelational } from './relational-model.js';

type Options = {
  session?: PoolClient | null;
  sort?: Record<string, 1 | -1>;
  projection?: Document;
  limit?: number;
  skip?: number;
  collation?: { strength?: number };
  upsert?: boolean;
  returnDocument?: 'before' | 'after';
};

type BulkOperation = {
  updateOne: { filter: Document; update: Document; upsert?: boolean };
};
type StoredRow = Document & { id: string };
const storageByConnection = new WeakMap<Connection, PostgresStorage>();
const retryableCodes = new Set(['40001', '40P01']);

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error
    ? error.code
    : undefined;
}

export function isDuplicateKey(error: unknown) {
  return errorCode(error) === '23505' || errorCode(error) === 11000;
}

class DocumentCursor {
  private offset = 0;

  private records?: Promise<Document[]>;

  constructor(private readonly load: () => Promise<Document[]>) {}

  async next() {
    return (await (this.records ??= this.load()))[this.offset++] ?? null;
  }

  async toArray() {
    return (await (this.records ??= this.load())).slice(this.offset);
  }

  close(callback?: (error: null) => void) {
    callback?.(null);
    return Promise.resolve();
  }
}

class PostgresCollection {
  readonly collectionName: string;
  private readonly table: string;

  constructor(
    private readonly storage: PostgresStorage,
    name: string,
  ) {
    this.collectionName = name;
    this.table = tableName(name);
  }

  find(filter: Document = {}, options: Options = {}) {
    return new DocumentCursor(async () => {
      const rows = await this.select(filter, options);
      return rows.map((row) =>
        project(hydrate(this.collectionName, row), options.projection),
      );
    });
  }

  findOne(filter: Document, options: Options = {}) {
    return this.find(filter, { ...options, limit: 1 }).next();
  }

  async countDocuments(filter: Document = {}, options: Options = {}) {
    const predicate = new RelationalPredicate(this.collectionName);
    const where = predicate.where(filter, options.collation?.strength === 2);
    const [result] = await this.storage.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ${this.table} t WHERE ${where}`,
      predicate.values,
      options.session,
    );
    return result.count;
  }

  private select(filter: Document, options: Options, lock = false) {
    const predicate = new RelationalPredicate(this.collectionName);
    const where = predicate.where(filter, options.collation?.strength === 2);
    const order = Object.entries(options.sort ?? {}).map(
      ([key, value]) =>
        `${key === '_id' ? 't.id' : `t.${escapeIdentifier(key)}`} ${value === -1 ? 'DESC NULLS LAST' : 'ASC NULLS FIRST'}`,
    );
    const sort = order.length
      ? `ORDER BY ${order.join(', ')}`
      : lock
        ? 'ORDER BY id'
        : '';
    const limit = options.limit
      ? `LIMIT ${predicate.parameter(Math.abs(options.limit))}`
      : '';
    const offset = options.skip
      ? `OFFSET ${predicate.parameter(options.skip)}`
      : '';
    return this.storage.query<StoredRow>(
      `SELECT ${selectColumns(this.collectionName)} FROM ${this.table} t WHERE ${where} ${sort} ${limit} ${offset} ${lock ? 'FOR UPDATE' : ''}`,
      predicate.values,
      options.session,
    );
  }

  async insertOne(document: Document, options: Options = {}) {
    const insertedId = document._id ?? new mongo.ObjectId();
    await this.storage.withSession(options.session, (session) =>
      writeRelational((sql, args) => this.storage.query(sql, args, session), this.collectionName, rowId(insertedId), document),
    );
    return { acknowledged: true, insertedId };
  }

  insertMany(documents: Document[], options: Options = {}) {
    return this.storage.withSession(options.session, async (session) => {
      const insertedIds: Record<number, unknown> = {};
      for (const [index, document] of documents.entries()) {
        const { insertedId } = await this.insertOne(document, { session });
        insertedIds[index] = insertedId;
      }
      return {
        acknowledged: true,
        insertedCount: documents.length,
        insertedIds,
      };
    });
  }

  updateOne(filter: Document, update: Document, options: Options = {}) {
    return this.update(filter, update, { ...options, limit: 1 });
  }

  updateMany(filter: Document, update: Document, options: Options = {}) {
    return this.update(filter, update, options);
  }

  async findOneAndUpdate(
    filter: Document,
    update: Document,
    options: Options = {},
  ) {
    const result = await this.update(filter, update, { ...options, limit: 1 });
    const selected =
      options.returnDocument === 'after' ? result.after : result.before;
    return selected ? project(selected, options.projection) : null;
  }

  private update(filter: Document, update: Document, options: Options) {
    return this.storage.withSession(options.session, async (session) => {
      const rows = await this.select(filter, { ...options, session }, true);
      const result: {
        acknowledged: boolean;
        matchedCount: number;
        modifiedCount: number;
        upsertedCount: number;
        upsertedId: unknown;
        before?: Document;
        after?: Document;
      } = {
        acknowledged: true,
        matchedCount: rows.length,
        modifiedCount: 0,
        upsertedCount: 0,
        upsertedId: null,
      };
      for (const row of rows) {
        const before = hydrate(this.collectionName, row);
        const after = applyUpdate(
          hydrate(this.collectionName, row),
          filter,
          update,
        );
        result.before = before;
        result.after = after;
        if (isDeepStrictEqual(before, after)) continue;
        await writeRelational(
          (sql, args) => this.storage.query(sql, args, session), this.collectionName, row.id, after, before,
        );
        result.modifiedCount++;
      }
      if (!rows.length && options.upsert) {
        const initial = Object.fromEntries(
          Object.entries(filter).filter(
            ([key, value]) =>
              !key.startsWith('$') &&
              !isDocument(value) &&
              !(value instanceof RegExp),
          ),
        );
        const document = applyUpdate(initial, filter, update, true);
        const { insertedId } = await this.insertOne(document, { session });
        result.upsertedCount = 1;
        result.upsertedId = insertedId;
        result.after = { ...document, _id: insertedId };
      }
      return result;
    });
  }

  async bulkWrite(operations: BulkOperation[], options: Options = {}) {
    return this.storage.withSession(options.session, async (session) => {
      const upsertedIds: Record<number, unknown> = {};
      let matchedCount = 0;
      let modifiedCount = 0;
      let upsertedCount = 0;
      for (const [index, { updateOne }] of operations.entries()) {
        const result = await this.updateOne(
          updateOne.filter,
          updateOne.update,
          {
            session,
            upsert: updateOne.upsert,
          },
        );
        matchedCount += result.matchedCount;
        modifiedCount += result.modifiedCount;
        upsertedCount += result.upsertedCount;
        if (result.upsertedCount) upsertedIds[index] = result.upsertedId;
      }
      return {
        acknowledged: true,
        insertedCount: 0,
        deletedCount: 0,
        matchedCount,
        modifiedCount,
        upsertedCount,
        upsertedIds,
      };
    });
  }

  async deleteOne(filter: Document, options: Options = {}) {
    const rows = await this.delete(filter, { ...options, limit: 1 });
    return { acknowledged: true, deletedCount: rows.length };
  }

  async deleteMany(filter: Document, options: Options = {}) {
    const rows = await this.delete(filter, options);
    return { acknowledged: true, deletedCount: rows.length };
  }

  async findOneAndDelete(filter: Document, options: Options = {}) {
    const [row] = await this.delete(filter, { ...options, limit: 1 });
    return row
      ? project(hydrate(this.collectionName, row), options.projection)
      : null;
  }

  private delete(filter: Document, options: Options) {
    return this.storage.withSession(options.session, async (session) => {
      const rows = await this.select(filter, { ...options, session }, true);
      if (rows.length) {
        await this.storage.query(
          `DELETE FROM ${this.table} WHERE id = ANY($1)`,
          [rows.map(({ id }) => id)], session,
        );
      }
      return rows;
    });
  }
}

export class PostgresStorage {
  private readonly pool: Pool;
  private retentionTimer?: NodeJS.Timeout;
  private retentionTask?: Promise<void>;

  constructor(
    config: { uri: string; timeoutMs: number },
    private readonly schema = 'public',
  ) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema))
      throw new Error('Invalid PostgreSQL schema');
    this.pool = new Pool({
      connectionString: config.uri,
      connectionTimeoutMillis: config.timeoutMs,
      options: `-c search_path=${schema}`,
    });
    this.pool.on('error', () =>
      new Logger(PostgresStorage.name).error(
        'An idle PostgreSQL connection failed.',
      ),
    );
  }

  async initialize(relational = true) {
    await this.transaction(async (client) => {
      if (this.schema !== 'public')
        await client.query(
          `CREATE SCHEMA IF NOT EXISTS ${escapeIdentifier(this.schema)}`,
        );
      await createSchema(client, relational);
    }, false);
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    query: string,
    values: unknown[] = [],
    session?: unknown,
  ): Promise<T[]> {
    if (session != null && !isPoolSession(session))
      throw new Error('Invalid PostgreSQL session');
    const result = await (session ?? this.pool).query<T>(query, values);
    return result.rows;
  }

  async withSession<T>(
    session: PoolClient | null | undefined,
    operation: (session: PoolClient) => Promise<T>,
  ) {
    if (session) return operation(session);
    return this.transaction(operation);
  }

  async transaction<T>(
    operation: (session: PoolClient) => Promise<T>,
    serializable = true,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const client = await this.pool.connect();
      try {
        await client.query(
          serializable ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN',
        );
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (!retryableCodes.has(String(errorCode(error))) || attempt >= 9)
          throw error;
      } finally {
        client.release();
      }
      await setTimeout(Math.min(100, 2 ** attempt) + Math.random() * 10);
    }
  }

  startRetention(forecastRetentionSeconds: number) {
    this.retentionTimer = setInterval(() => {
      if (this.retentionTask) return;
      this.retentionTask = this.pruneExpired(forecastRetentionSeconds)
        .catch(() =>
          new Logger(PostgresStorage.name).warn(
            'Could not prune expired PostgreSQL rows.',
          ),
        )
        .finally(() => {
          this.retentionTask = undefined;
        });
    }, 60_000);
    this.retentionTimer.unref();
  }

  private async pruneExpired(forecastRetentionSeconds: number) {
    const cutoffs = [
      ['refresh_sessions', 'expiresAt', 0],
      ['node_observations', 'validUntil', 86_400],
      ['node_submissions', 'createdAt', forecastRetentionSeconds],
    ] as const;
    for (const [name, property, seconds] of cutoffs) {
      const table = tableName(name);
      await this.query(
        `
        DELETE FROM ${table} WHERE id IN (
          SELECT id FROM ${table} WHERE ${escapeIdentifier(property)} <= $1
          ORDER BY ${escapeIdentifier(property)} LIMIT 5000 FOR UPDATE SKIP LOCKED
        )
      `,
        [new Date(Date.now() - seconds * 1_000)],
      );
    }
  }

  dropTestSchema() {
    if (this.schema === 'public')
      throw new Error('Refusing to drop the public schema');
    return this.query(`DROP SCHEMA ${escapeIdentifier(this.schema)} CASCADE`);
  }

  close() {
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    return Promise.resolve(this.retentionTask).then(() => this.pool.end());
  }

  /** Use the existing Mongoose validation, casting and projections without a MongoDB client. */
  modelConnection(): Connection {
    const mongoose = new Mongoose({
      autoCreate: false,
      autoIndex: false,
      bufferCommands: false,
    });
    const connection = mongoose.createConnection();
    const collections = new Map(
      Array.from(applicationCollections, (name) => [
        name,
        new PostgresCollection(this, name),
      ]),
    );
    const db = {
      collection: (name: string) => {
        tableName(name);
        return collections.get(name)!;
      },
    };
    // Mongoose calls only the local collection methods for persistence. The
    // transaction object is opaque to models and carries the current PG client.
    Object.assign(connection, {
      db,
      readyState: 1,
      transaction: <T>(operation: (client: PoolClient) => Promise<T>) =>
        this.transaction(operation),
    });
    storageByConnection.set(connection, this);
    return connection;
  }
}

function isPoolSession(session: unknown): session is PoolClient {
  return (
    typeof session === 'object' &&
    session !== null &&
    'query' in session &&
    'release' in session
  );
}

export function postgresFor(connection: Connection) {
  const storage = storageByConnection.get(connection);
  if (!storage) throw new Error('Expected a PostgreSQL model connection');
  return storage;
}
