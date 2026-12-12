import { randomUUID } from 'node:crypto';
import { mongo } from 'mongoose';
import { parseApplicationConfig } from '../src/config/application.config.js';
import { migrateForecasts } from '../src/control-plane/commands/migrate-forecasts.js';
import { migratePostgres } from '../src/control-plane/commands/migrate-postgres.js';
import { decode } from '../src/storage/postgres-document.js';
import { PostgresStorage } from '../src/storage/postgres-storage.js';

const mongoUri = process.env.BKTRAFFIC_TEST_MONGODB_URI;
const postgresUri = process.env.BKTRAFFIC_TEST_POSTGRES_URL;
const timestamp = '2026-12-05T10:30:00Z';

describe.runIf(Boolean(mongoUri && postgresUri))(
  'MongoDB import into PostgreSQL',
  () => {
    const config = parseApplicationConfig({});
    let client: mongo.MongoClient;
    let source: mongo.Db;
    let destination: PostgresStorage;

    beforeEach(async () => {
      const name = `bktraffic_test_${randomUUID().replaceAll('-', '')}`;
      client = await new mongo.MongoClient(mongoUri!, {
        serverSelectionTimeoutMS: 5000,
      }).connect();
      source = client.db(name);
      destination = new PostgresStorage(
        { uri: postgresUri!, timeoutMs: 5000 },
        name,
      );
      await destination.initialize(false);
    });

    afterEach(async () => {
      if (source) await source.dropDatabase();
      if (client) await client.close();
      if (destination) {
        await destination.dropTestSchema();
        await destination.close();
      }
    });

    it('preserves linked IDs, dates, hashes, binary data and additional collections', async () => {
      const ownerId = randomUUID();
      const agentId = randomUUID();
      const nodeId = randomUUID();
      const createdAt = new Date('2026-12-10T00:00:00Z');
      const binary = new mongo.BSON.Binary(Buffer.from([1, 2, 3]));
      const objectId = new mongo.ObjectId();
      await source
        .collection<{ _id: string; email: string; passwordHash: string }>(
          'users',
        )
        .insertOne({
          _id: ownerId,
          email: 'legacy@example.com',
          passwordHash: 'existing-hash',
        });
      await source
        .collection<mongo.Document & { _id: string }>('agents')
        .insertOne({
          _id: agentId,
          ownerId,
          managedNodes: [nodeId],
          apiKeyHash: 'existing-key-hash',
          createdAt,
          lastSubmissions: { [nodeId]: createdAt },
        });
      await source
        .collection<{ _id: string; h3Cells: string[] }>('nodes')
        .insertOne({ _id: nodeId, h3Cells: ['h3'] });
      await source.collection('node_submissions').insertOne({
        _id: objectId,
        agentId,
        nodeId,
        createdAt,
        payload: binary,
      });
      await source
        .collection('previous_settings')
        .insertOne({ _id: objectId, createdAt });

      const counts = await migratePostgres(source, destination);
      expect(counts).toMatchObject({
        agents: 1,
        users: 1,
        nodes: 1,
        node_submissions: 1,
        previous_settings: 1,
      });
      const [agent] = await destination.query(
        'SELECT a.id, a."ownerId", a."apiKeyHash", a."createdAt", n."nodeId", n."lastSubmission" FROM agents a JOIN agent_nodes n ON n."agentId"=a.id WHERE a.id=$1',
        [agentId],
      );
      expect(agent).toMatchObject({
        id: agentId, ownerId, nodeId, apiKeyHash: 'existing-key-hash', createdAt, lastSubmission: createdAt,
      });
      const [prediction] = await destination.query<{ document: unknown }>(
        'SELECT document FROM legacy_v6_node_submissions WHERE id = $1',
        [objectId.toHexString()],
      );
      expect(decode(prediction.document)).toMatchObject({
        _id: objectId,
        payload: binary,
      });
      const [archived] = await destination.query<{ document: unknown }>(
        'SELECT document FROM mongo_archive WHERE collection = $1',
        ['previous_settings'],
      );
      expect(decode(archived.document)).toMatchObject({
        _id: objectId,
        createdAt,
      });
      await expect(migratePostgres(source, destination)).rejects.toThrow(
        'destination must be empty',
      );
      expect(await source.collection('agents').countDocuments()).toBe(1);
    });

    it('rolls back imported rows when migrated data violates a unique constraint', async () => {
      await source.collection('agents').insertOne({ ownerId: 'owner' });
      await source
        .collection('users')
        .insertMany([
          { email: 'duplicate@example.com' },
          { email: 'duplicate@example.com' },
        ]);
      await expect(migratePostgres(source, destination)).rejects.toMatchObject({
        code: '23505',
      });
      expect(await destination.query('SELECT id FROM agents')).toEqual([]);
      expect(await destination.query('SELECT id FROM users')).toEqual([]);
    });

    it('migrates legacy timestamps and collisions once while retaining distinct issuance times', async () => {
      const agentId = randomUUID();
      const nodeId = randomUUID();
      const nodes = source.collection<{ _id: string }>('nodes');
      await nodes.insertOne({ _id: nodeId });
      const stored = source.collection<{
        _id: string;
        agentId: string;
        nodeId: string;
        createdAt: Date;
        timestamp: Date;
        confidence: number;
        predictedSpeed?: number;
      }>('node_submissions');
      const bucket = new Date(timestamp);
      const generatedAt = new Date(bucket.getTime() - 300_000);
      const legacy = (
        id: string,
        offset: number,
        speed: number,
        createdAt = generatedAt,
      ) => ({
        _id: id,
        agentId,
        nodeId,
        createdAt,
        timestamp: new Date(bucket.getTime() + offset),
        confidence: 0.8,
        predictedSpeed: speed,
      });
      await stored.insertMany([
        legacy('a', 0, 10),
        legacy('z', 7_000, 20),
        legacy('older', -5_000, 10, new Date(generatedAt.getTime() - 60_000)),
        legacy('late', 0, 10, bucket),
      ]);
      await stored.createIndex({ timestamp: 1 });
      const migrate = () => migrateForecasts(source, config);
      expect(await migrate()).toMatchObject({
        defaultedNodes: 1,
        quarantined: 1,
        duplicates: 1,
      });
      const data = await stored.find().sort({ _id: 1 }).toArray();
      expect(data).toHaveLength(3);
      expect(await stored.indexExists('timestamp_1')).toBe(false);
      expect(data.find((row) => String(row._id) === 'z')).toMatchObject({
        timestamp: bucket,
        rawTimestamp: new Date(bucket.getTime() + 7_000),
        generatedAt,
        speedRatio: 0.5,
        freeFlowVersion: 1,
        modelVersion: 'legacy',
        horizonMinutes: 5,
      });
      expect(await nodes.findOne({ _id: nodeId })).toMatchObject({
        freeFlowSpeed: 40,
        freeFlowNeedsReview: true,
      });
      expect(await migrate()).toEqual({
        defaultedNodes: 0,
        quarantined: 0,
        duplicates: 0,
        migrated: 0,
      });
      expect(await stored.find().sort({ _id: 1 }).toArray()).toEqual(data);
    });
  },
);
