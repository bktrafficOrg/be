import { randomUUID } from 'node:crypto';
import { PostgresStorage } from '../src/storage/postgres-storage.js';
import { json } from '../src/storage/postgres-document.js';
import {
  inventoryLegacy,
  rollbackRelational,
} from '../src/storage/relational-migration.js';

const uri = process.env.BKTRAFFIC_TEST_POSTGRES_URL;
describe.runIf(Boolean(uri))('relational migration v7', () => {
  let storage: PostgresStorage;
  beforeEach(async () => {
    storage = new PostgresStorage(
      { uri: uri!, timeoutMs: 5000 },
      `bktraffic_rel_${randomUUID().replaceAll('-', '')}`,
    );
    await storage.initialize(false);
  });
  afterEach(async () => {
    await storage.dropTestSchema();
    await storage.close();
  });
  const seed = (
    table: 'users' | 'agents' | 'nodes',
    id: string,
    fields: Record<string, unknown>,
  ) =>
    storage.query(`INSERT INTO ${table} VALUES ($1,$2)`, [
      id,
      json({ _id: id, ...fields }),
    ]);

  it('inventories legacy types, validates normalized relations and rolls back current writes', async () => {
    const owner = randomUUID();
    const agent = randomUUID();
    const node = randomUUID();
    const at = new Date('2026-01-10T08:12:14.999Z');
    await seed('users', owner, {
      email: 'legacy@example.com',
      agentQuota: Number.MAX_SAFE_INTEGER,
      role: 'USER',
      status: 'ACTIVE',
      authVersion: 0,
      unrecognized: { original: true },
    });
    await seed('nodes', node, {
      h3Cells: ['a', 'b', 'a'],
      coordinates: [
        [10.1, 106.8],
        [10.2, 106.9],
      ],
    });
    await seed('agents', agent, {
      ownerId: owner,
      status: 'ONLINE',
      apiKeyHash: 'test',
      managedNodes: [node],
      lastSubmissions: { [node]: at },
      createdAt: at,
      connections: [],
    });
    expect(await storage.transaction(inventoryLegacy)).toMatchObject({
      agents: { rows: '1', fields: { createdAt: { 'extended-date': '1' } } },
    });
    await storage.initialize();
    await storage.initialize();
    expect(
      await storage.query('SELECT "nodeId","lastSubmission" FROM agent_nodes'),
    ).toEqual([{ nodeId: node, lastSubmission: at }]);
    expect(
      await storage.query('SELECT cell FROM node_h3_cells ORDER BY position'),
    ).toEqual([{ cell: 'a' }, { cell: 'b' }, { cell: 'a' }]);
    expect(await storage.query('SELECT "agentQuota" FROM users')).toEqual([
      { agentQuota: String(Number.MAX_SAFE_INTEGER) },
    ]);
    expect(
      await storage.query(`SELECT table_name FROM information_schema.columns
      WHERE table_schema=current_schema() AND column_name='document' AND table_name NOT LIKE 'legacy_v6_%' AND table_name <> 'mongo_archive'`),
    ).toEqual([]);
    await expect(
      storage.query(
        'INSERT INTO agent_nodes ("agentId","nodeId",position) VALUES ($1,$2,2)',
        [agent, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await storage.query('UPDATE users SET "displayName"=$1 WHERE id=$2', [
      'After migration',
      owner,
    ]);
    await storage.transaction(rollbackRelational, false);
    expect(await storage.query('SELECT document FROM users')).toMatchObject([
      {
        document: {
          displayName: 'After migration',
          unrecognized: { original: true },
        },
      },
    ]);
    expect(await storage.query('SELECT document FROM agents')).toMatchObject([
      {
        document: {
          managedNodes: [node],
          createdAt: { $date: at.toISOString() },
          connections: [],
        },
      },
    ]);
    await storage.initialize();
    expect(await storage.query('SELECT "displayName" FROM users')).toEqual([
      { displayName: 'After migration' },
    ]);
  });

  it('preserves effective sharing for agents upgraded from schema v7', async () => {
    const privateAgent = randomUUID();
    const publicAgent = randomUUID();
    const legacyAgent = randomUUID();
    await seed('agents', privateAgent, { flMode: 'PRIVATE' });
    await seed('agents', publicAgent, { flMode: 'PUBLIC' });
    await seed('agents', legacyAgent, {});
    await storage.initialize();
    await storage.query('ALTER TABLE agents DROP COLUMN "shareNodeData"');
    await storage.query('DELETE FROM bktraffic_schema WHERE version=8');

    await storage.initialize();
    expect(await storage.query('SELECT id, "shareNodeData" FROM agents')).toEqual(
      expect.arrayContaining([
        { id: privateAgent, shareNodeData: false },
        { id: publicAgent, shareNodeData: true },
        { id: legacyAgent, shareNodeData: true },
      ]),
    );
    await storage.query('UPDATE agents SET "shareNodeData"=true WHERE id=$1', [
      privateAgent,
    ]);
    await storage.initialize();
    expect(await storage.query('SELECT "shareNodeData" FROM agents WHERE id=$1', [
      privateAgent,
    ])).toEqual([{ shareNodeData: true }]);
  });

  it('rejects an active orphan atomically and leaves legacy data intact', async () => {
    const agent = randomUUID();
    await seed('agents', agent, {
      ownerId: randomUUID(),
      status: 'ONLINE',
      managedNodes: [],
    });
    await expect(storage.initialize()).rejects.toThrow(
      'agents.ownerId has 1 orphan references',
    );
    expect(await storage.query('SELECT id FROM agents')).toEqual([
      { id: agent },
    ]);
    expect(
      await storage.query(
        'SELECT version FROM bktraffic_schema WHERE version=7',
      ),
    ).toEqual([]);
  });
});
