import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { hash } from 'argon2';
import {
  type Credentials,
  type GetTokenOptions,
  type VerifyIdTokenOptions,
  LoginTicket,
  OAuth2Client,
} from 'google-auth-library';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Model } from 'mongoose';
import { json } from '../src/storage/postgres-document.js';
import { PostgresStorage } from '../src/storage/postgres-storage.js';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import {
  applicationConfig,
  parseApplicationConfig,
} from '../src/config/application.config.js';
import { SubmissionService } from '../src/control-plane/submissions/submission.service.js';
import { AgentService } from '../src/control-plane/agents/agent.service.js';
import { GoogleOAuthService } from '../src/control-plane/identity/google-oauth.service.js';
import { CheckoutIdempotencyInterceptor } from '../src/control-plane/subscriptions/checkout-idempotency.interceptor.js';
import { SubscriptionsService } from '../src/control-plane/subscriptions/subscriptions.service.js';
import { AuditService } from '../src/control-plane/audit/audit.service.js';
import { AuditLogEntity } from '../src/control-plane/audit/entities/audit-log.entity.js';
import { FlServerEntity } from '../src/control-plane/fl/fl.entities.js';
import { FlModule } from '../src/control-plane/fl/fl.module.js';
import { FlRepository } from '../src/control-plane/fl/fl.repository.js';
import { RefreshSessionEntity } from '../src/control-plane/identity/entities/refresh-session.entity.js';
import {
  SubscriptionEntity,
  SubscriptionPlan,
  SubscriptionStatus,
} from '../src/control-plane/subscriptions/entities/subscription.entity.js';
import { NodeSubmissionEntity } from '../src/control-plane/submissions/entities/node-submission.entity.js';
import {
  UserEntity,
  UserRole,
  UserStatus,
} from '../src/control-plane/identity/entities/user.entity.js';
import { RedisRateLimitStorage } from '../src/control-plane/rate-limit/rate-limit.module.js';
import {
  AgentEntity,
  AgentStatus,
} from '../src/control-plane/agents/entities/agent.entity.js';
import { NodeEntity } from '../src/topology/entities/node.entity.js';
import { TomtomService } from '../src/tomtom/tomtom.service.js';
import { RegistrationRepository } from '../src/topology/storage/registration.repository.js';
import { RedisCoverageCache } from '../src/topology/storage/redis-coverage.cache.js';

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail }) },
}));

const uri = process.env.BKTRAFFIC_TEST_POSTGRES_URL;
const checkoutRedisUrl = process.env.BKTRAFFIC_TEST_REDIS_URL;
const firstPath = [
  [10.771, 106.657],
  [10.7711, 106.6571],
];
const secondPath = [
  [10.775, 106.66],
  [10.7751, 106.6601],
];
const password = 'control plane test credential';
const timestamp = '2026-12-05T10:30:00Z';
const prediction = (nodeId: string) => ({
  nodeId,
  speedRatio: 0.65,
  confidence: 0.89,
  timestamp,
  generatedAt: '2026-12-05T10:20:00Z',
  modelVersion: 'test-v1',
  freeFlowVersion: 1,
});

type Provisioned = { agentId: string; apiKey: string; managedNodes: string[] };
type Registration = { agentId: string; managedNodes: string[] };

function refreshCookie(headers: Record<string, unknown>) {
  const cookies = headers['set-cookie'] as string[];
  return cookies.find((cookie) => cookie.startsWith('refresh_token='))!;
}

describe.runIf(Boolean(uri))('Control plane with PostgreSQL transactions', () => {
  let storage: PostgresStorage;
  let app: INestApplication<App>;
  let users: Model<UserEntity>;
  let agents: Model<AgentEntity>;
  let nodes: Model<NodeEntity>;
  let ownerId: string;
  let admin: string;
  let collaborator: string;
  let rateLimiter: ThrottlerStorageService;
  let provisionedCount: number;
  let config: ReturnType<typeof parseApplicationConfig>;
  const http = () => request(app.getHttpServer());
  const setLegacyRole = () => storage.query(
    "UPDATE users SET document = jsonb_set(document, '{role}', $2::jsonb) WHERE id = $1",
    [ownerId, json('COLLABORATOR')],
  );

  async function login(email: string, credential = password) {
    return http()
      .post('/auth/login')
      .send({ email, password: credential })
      .expect(200);
  }

  async function provision(as = collaborator, paths?: number[][][]) {
    const latitude = 11 + 0.01 * provisionedCount++;
    const route = paths ?? [
      [
        [latitude, 106.65],
        [latitude + 0.0001, 106.6501],
      ],
    ];
    const response = await http()
      .post('/agents')
      .auth(as, { type: 'bearer' })
      .send({ paths: route })
      .expect(201);
    return response.body as Provisioned;
  }

  function register(agent: Provisioned, paths = [firstPath]) {
    return http()
      .post('/topology/register')
      .set('x-api-key', agent.apiKey)
      .send({ paths });
  }

  async function registerFlServer(name: string) {
    const response = await http()
      .post('/admin/fl-servers')
      .auth(admin, { type: 'bearer' })
      .send({ name })
      .expect(201)
      .expect('Cache-Control', 'no-store');
    return response.body as { serverId: string; apiKey: string };
  }

  beforeEach(async () => {
    provisionedCount = 0;
    sendMail.mockReset();
    sendMail.mockResolvedValue(undefined);
    storage = new PostgresStorage({ uri: uri!, timeoutMs: 5000 },
      `bktraffic_test_${randomUUID().replaceAll('-', '')}`);
    await storage.initialize();
    const connection = storage.modelConnection();
    rateLimiter = new ThrottlerStorageService();
    config = parseApplicationConfig({
      ...process.env,
      ...(checkoutRedisUrl && { REDIS_URL: checkoutRedisUrl }),
      SMTP_URL: 'smtps://smtp.example.com:465',
      SMTP_FROM: 'welcome@example.com',
    });
    config.payos = undefined;
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(applicationConfig.KEY)
      .useValue(config)
      .overrideProvider(getConnectionToken())
      .useValue(connection)
      .overrideProvider(RedisRateLimitStorage)
      .useValue(rateLimiter)
      .overrideProvider(RedisCoverageCache)
      .useValue({ get: async () => undefined, set: async () => undefined })
      .overrideProvider(GoogleOAuthService)
      .useValue({
        complete: ({ code }: { code: string }) => {
          if (code === 'google-test-code')
            return { subject: '123456789', email: 'google@example.com' };
          if (code === 'google-collision-code')
            return { subject: '987654321', email: 'owner@example.com' };
          return { subject: '555555555', email: 'new-google@example.com' };
        },
      });
    if (!checkoutRedisUrl) {
      builder.overrideInterceptor(CheckoutIdempotencyInterceptor).useValue({
        intercept: (_context: unknown, next: { handle: () => unknown }) =>
          next.handle(),
      });
    }
    const fixture = await builder.compile();
    users = fixture.get(getModelToken(UserEntity.name));
    agents = fixture.get(getModelToken(AgentEntity.name));
    nodes = fixture.get(getModelToken(NodeEntity.name));
    app = fixture.createNestApplication();
    await app.init();

    ownerId = randomUUID();
    const passwordHash = await hash(password);
    await users.create([
      {
        _id: ownerId,
        email: 'owner@example.com',
        passwordHash,
        role: UserRole.USER,
        maxAgentsAllowed: 5,
      },
      {
        _id: randomUUID(),
        email: 'admin@example.com',
        passwordHash,
        role: UserRole.ADMIN,
      },
    ]);
    collaborator = (await login('owner@example.com')).body
      .access_token as string;
    admin = (await login('admin@example.com')).body.access_token as string;
  }, 15000);

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (storage) await storage.dropTestSchema();
    if (app) await app.close();
    else if (storage) await storage.close();
  });

  it('syncs bucket settings and delivers commands only to the addressed agent', async () => {
    const first = await provision();
    const second = await provision();
    const path = `/agents/${first.agentId}`;
    const poll = () => http().get('/api/agents/me/topology').set('x-api-key', first.apiKey);
    const metadata = (agent: Provisioned) =>
      http().get('/api/agents/me/metadata').set('x-api-key', agent.apiKey);
    const enqueue = () => http().post(`${path}/commands`).auth(collaborator, { type: 'bearer' });
    const payload = { command: 'FORCE_TRAIN' };
    await enqueue().send(payload).expect(409);
    const initial = await poll().expect(200);
    expect(initial.body.localTraining).toEqual({ enforceMinBuckets: true, minTrainingBuckets: 96 });

    const localTraining = { enforceMinBuckets: false, minTrainingBuckets: 16 };
    const patch = () => http().patch(`${path}/config`).auth(collaborator, { type: 'bearer' });
    await patch().send({ localTraining: { minTrainingBuckets: 16 } }).expect(200);
    const saved = await patch().send({ localTraining: { enforceMinBuckets: false } }).expect(200);
    expect(saved.body.localTraining).toEqual(localTraining);
    const updated = await poll().set('If-None-Match', initial.headers.etag).expect(200);
    expect(updated.body.localTraining).toEqual(localTraining);
    await poll().set('If-None-Match', updated.headers.etag).expect(304);

    await enqueue().send({ command: 'INVALID_COMMAND' }).expect(400);
    const queued = await enqueue().send(payload).expect(202);
    const { commandId, expiresAt } = queued.body;
    expect(queued.body.status).toBe('PENDING');
    expect((await metadata(first).expect(200)).body.pendingCommands).toEqual([
      { ...payload, commandId, expiresAt },
    ]);
    expect((await metadata(second).expect(200)).body.pendingCommands).toEqual([]);

    const ack = (agent: Provisioned) => http().post(`${path}/commands/${commandId}/ack`)
      .set('x-api-key', agent.apiKey).send({ status: 'COMPLETED' });
    await ack(second).expect(403);
    await ack(first).expect(204);
    await ack(first).expect(204);
    expect((await metadata(first).expect(200)).body.pendingCommands).toEqual([]);
  });

  it('advertises FL servers only to eligible agents and revalidates connection changes', async () => {
    const first = await provision();
    const second = await provision();
    const server = await registerFlServer('HCMC');
    const path = `/admin/fl-servers/${server.serverId}`;
    const patch = () =>
      http().patch(`${path}/connection`).auth(admin, { type: 'bearer' });
    const poll = (agent: Provisioned) =>
      http().get('/api/agents/me/topology').set('x-api-key', agent.apiKey);
    const endpoint = {
      id: server.serverId,
      name: 'HCMC',
      grpc_addr: 'fl.example:443',
    };

    await http().get(path).auth(admin, { type: 'bearer' }).expect(200, {
      serverId: server.serverId,
      name: 'HCMC',
      grpcAddr: null,
      accessPolicy: 'ACCEPT_ALL',
      whitelistedAgentIds: [],
    });
    const initial = await poll(first).expect(200);
    expect(initial.body.fl_servers).toEqual([]);
    expect(initial.body).not.toHaveProperty('flServerAddr');
    expect(initial.body).not.toHaveProperty('flAddr');
    await patch().send({ grpcAddr: '  fl.example:443  ' }).expect(200);
    const publicTopology = await poll(first)
      .set('If-None-Match', initial.get('ETag')!)
      .expect(200);
    expect(publicTopology.body.fl_servers).toEqual([endpoint]);
    expect((await poll(second).expect(200)).body.fl_servers).toEqual([
      endpoint,
    ]);

    await patch()
      .send({ accessPolicy: 'WHITELIST', whitelistedAgentIds: [first.agentId] })
      .expect(200);
    const allowed = await poll(first)
      .set('If-None-Match', publicTopology.get('ETag')!)
      .expect(200);
    expect(allowed.body.fl_servers).toEqual([endpoint]);
    const excluded = await poll(second).expect(200);
    expect(excluded.body.fl_servers).toEqual([]);
    await poll(second).set('If-None-Match', excluded.get('ETag')!).expect(304);

    await http()
      .patch(`${path}/config`)
      .auth(admin, { type: 'bearer' })
      .set('If-Match', `"fl-${server.serverId}-v1"`)
      .send({ training_enabled: true })
      .expect(200);
    const verify = (agent: Provisioned) =>
      http()
        .post(`/internal/fl/servers/${server.serverId}/agents/verify`)
        .auth(server.apiKey, { type: 'bearer' })
        .send({ apiKey: agent.apiKey });
    await verify(first).expect(200);
    const denied = await verify(second).expect(403);
    expect(denied.body.code).toBe('FL_AGENT_NOT_WHITELISTED');

    await patch()
      .send({ whitelistedAgentIds: [second.agentId] })
      .expect(200);
    const added = await poll(second)
      .set('If-None-Match', excluded.get('ETag')!)
      .expect(200);
    expect(added.body.fl_servers).toEqual([endpoint]);
    const removed = await poll(first)
      .set('If-None-Match', allowed.get('ETag')!)
      .expect(200);
    expect(removed.body.fl_servers).toEqual([]);

    await patch().send({ grpcAddr: '' }).expect(200);
    const cleared = await poll(second)
      .set('If-None-Match', added.get('ETag')!)
      .expect(200);
    expect(cleared.body.fl_servers).toEqual([]);
  });

  it('uses per-server ETags, serializes competing FL config writes and rolls back a failed audit', async () => {
    // Keep the request budget independent from the configuration scenarios below.
    const increment = rateLimiter.increment.bind(rateLimiter);
    vi.spyOn(rateLimiter, 'increment').mockImplementation(
      (key, ttl, limit, blockDuration, name) =>
        increment(key, ttl, Math.max(limit, 20), blockDuration, name),
    );
    const root = '/admin/fl-servers';
    await http().get(root).expect(401);
    await http().get(root).auth(collaborator, { type: 'bearer' }).expect(403);
    const server = await registerFlServer('HCMC');
    const other = await registerFlServer('Hanoi');
    const adminConfig = `${root}/${server.serverId}/config`;
    const internalConfig = `/internal/fl/servers/${server.serverId}/config`;
    const current = () =>
      http().get(adminConfig).auth(admin, { type: 'bearer' });
    const poll = (token: string) =>
      http().get(internalConfig).auth(token, { type: 'bearer' });
    const patch = () =>
      http().patch(adminConfig).auth(admin, { type: 'bearer' });
    const audits = () =>
      http()
        .get(`${root}/${server.serverId}/audit-logs`)
        .auth(admin, { type: 'bearer' });

    const initial = await current().expect(200);
    const etag = initial.get('ETag')!;
    expect(initial.body).toMatchObject({
      serverId: server.serverId,
      configVersion: 1,
      training_enabled: false,
    });
    expect(initial.body).not.toHaveProperty('apiKey');
    expect(initial.body).not.toHaveProperty('apiKeyHash');
    const stored = await app
      .get<Model<FlServerEntity>>(getModelToken(FlServerEntity.name))
      .findById(server.serverId)
      .select('+apiKeyHash')
      .lean()
      .exec();
    expect(stored?.apiKeyHash).toBe(
      `sha256:${createHash('sha256').update(server.apiKey).digest('hex')}`,
    );

    await poll(other.apiKey).set('If-None-Match', etag).expect(401);
    await poll(server.apiKey).expect(200).expect('ETag', etag);
    const unchanged = await poll(server.apiKey)
      .set('If-None-Match', `"unrelated", W/${etag}`)
      .expect(304)
      .expect('ETag', etag);
    expect(unchanged.text).toBe('');

    await patch().send({ training_enabled: true }).expect(428);
    await patch()
      .set('If-Match', '*')
      .send({ training_enabled: true })
      .expect(412);
    await patch()
      .set('If-Match', etag)
      .send({ round: { min_clients: 11 } })
      .expect(400);
    await patch()
      .set('If-Match', etag)
      .send({ round: { schedule_cron: '*/60 2 * * mon-fri' } })
      .expect(400);
    await patch()
      .set('If-Match', etag)
      .send({ quality_gate: { mode: 'ABSOLUTE' } })
      .expect(400);
    await patch()
      .set('If-Match', etag)
      .send({ quality_gate: { mode: 'RATIO', max_abs_loss: 50 } })
      .expect(400);
    await patch()
      .set('If-Match', etag)
      .send({ quality_gate: { mode: 'BOTH', max_loss_ratio_vs_baseline: 2.5 } })
      .expect(400);

    const results = await Promise.all([
      patch().set('If-Match', etag).send({ training_enabled: true }),
      patch()
        .set('If-Match', etag)
        .send({ fedprox: { local_epochs: 4 } }),
    ]);
    expect(
      results.map((result) => result.status).sort((a, b) => a - b),
    ).toEqual([200, 412]);
    const accepted = results.find((result) => result.status === 200)!;
    const nextEtag = accepted.get('ETag')!;
    expect(accepted.body).toHaveProperty('configVersion', 2);
    expect(nextEtag).not.toEqual(etag);
    const changed = await poll(server.apiKey)
      .set('If-None-Match', etag)
      .expect(200)
      .expect('ETag', nextEtag);
    expect(changed.text).toBe(accepted.text);

    const auditFailure = vi
      .spyOn(app.get(FlRepository), 'appendAudit')
      .mockRejectedValueOnce(new Error('audit failure'));
    try {
      await patch()
        .set('If-Match', nextEtag)
        .send({ quality_gate: { mode: 'DISABLED' } })
        .expect(500);
    } finally {
      auditFailure.mockRestore();
    }
    await current().expect(200).expect('ETag', nextEtag);
    const history = await audits().expect(200);
    expect(history.body).toEqual({
      items: [
        expect.objectContaining({
          serverId: server.serverId,
          changedBy: expect.any(String),
          timestamp: expect.any(String),
          oldValues: expect.objectContaining({ configVersion: 1 }),
          newValues: expect.objectContaining({ configVersion: 2 }),
        }),
      ],
      nextCursor: null,
    });

    await patch()
      .set('If-Match', nextEtag)
      .send({ quality_gate: { mode: 'DISABLED' } })
      .expect(200);
    const disabled = await current().expect(200);
    expect(disabled.body).toHaveProperty('quality_gate', { mode: 'DISABLED' });

    await patch()
      .set('If-Match', `W/${disabled.get('ETag')}`)
      .send({ training_enabled: false })
      .expect(200);
  });

  it('allows only admins to delete offline FL servers and revokes the server credential', async () => {
    const { serverId, apiKey } = await registerFlServer('Retired server');
    const url = `/admin/fl-servers/${serverId}`;
    const remove = () => http().delete(url).auth(admin, { type: 'bearer' });
    await http().delete(url).auth(collaborator, { type: 'bearer' }).expect(403);
    await http()
      .post(`/internal/fl/servers/${serverId}/heartbeat`)
      .auth(apiKey, { type: 'bearer' })
      .send({
        appliedConfigVersion: 1,
        roundId: '1',
        roundStatus: 'COLLECTING',
        validClientsCount: 1,
        modelVersion: 'fl-r0000',
      })
      .expect(204);
    await remove().expect(409);
    await app.get<Model<FlServerEntity>>(getModelToken(FlServerEntity.name))
      .updateOne({ _id: serverId }, { lastHeartbeat: new Date(0) });
    await remove().expect(204);
    await remove().expect(404);
    await http()
      .get('/admin/fl-servers')
      .auth(admin, { type: 'bearer' })
      .expect(200, []);
    await http()
      .get(`/internal/fl/servers/${serverId}/config`)
      .auth(apiKey, { type: 'bearer' })
      .expect(401);
  });

  it('tracks FL round history and heartbeat independently of Edge Agent training access', async () => {
    const { serverId, apiKey } = await registerFlServer('HCMC');
    const internal = `/internal/fl/servers/${serverId}`;
    const list = () =>
      http().get('/admin/fl-servers').auth(admin, { type: 'bearer' });
    const history = () =>
      http()
        .get(`/admin/fl-servers/${serverId}/history`)
        .auth(admin, { type: 'bearer' });
    const beat = () =>
      http().post(`${internal}/heartbeat`).auth(apiKey, { type: 'bearer' });
    const initial = await list().expect(200);
    expect(initial.body).toEqual([
      expect.objectContaining({
        serverId,
        status: 'OFFLINE',
        schemaVersion: 'v1',
        lastHeartbeat: null,
      }),
    ]);

    const heartbeat = {
      appliedConfigVersion: 1,
      roundId: '1',
      roundStatus: 'COLLECTING',
      validClientsCount: 0,
      modelVersion: 'fl-r0000',
    };
    await beat()
      .send({ ...heartbeat, appliedConfigVersion: 2 })
      .expect(400);
    await beat().send(heartbeat).expect(204);
    await beat()
      .send({ ...heartbeat, validClientsCount: 1 })
      .expect(204);
    expect((await history().expect(200)).body).toMatchObject({
      items: [heartbeat],
    });
    await beat()
      .send({
        ...heartbeat,
        roundStatus: 'COMMITTED',
        schemaVersion: 'v2',
        validClientsCount: 2,
        modelVersion: 'fl-r0001',
      })
      .expect(204);
    const online = await list().expect(200);
    expect(online.body).toEqual([
      expect.objectContaining({
        serverId,
        status: 'ONLINE',
        schemaVersion: 'v2',
        currentRoundStatus: 'COMMITTED',
        currentModelVersion: 'fl-r0001',
        validClientsCount: 2,
      }),
    ]);
    expect(online.body[0]).not.toHaveProperty('apiKeyHash');
    const roundHistory = await history().expect(200);
    expect(roundHistory.body).toMatchObject({
      items: [{ roundStatus: 'COMMITTED' }, { roundStatus: 'COLLECTING' }],
    });

    await beat().send(heartbeat).expect(204);
    expect((await list().expect(200)).body[0]).toHaveProperty(
      'schemaVersion',
      'v2',
    );

    const flServers = app.get<Model<FlServerEntity>>(
      getModelToken(FlServerEntity.name),
    );
    await flServers.updateOne(
      { _id: serverId },
      {
        lastHeartbeat: new Date(
          Date.now() - (config.flHeartbeatTimeoutSeconds + 1) * 1000,
        ),
      },
    );
    expect((await list().expect(200)).body[0]).toHaveProperty(
      'status',
      'OFFLINE',
    );

    const agent = await provision();
    const verify = (key = apiKey) =>
      http().post(`${internal}/agents/verify`).auth(key, { type: 'bearer' });
    const access = (token: string) =>
      http()
        .put(`/admin/fl-agents/${agent.agentId}/access`)
        .auth(token, { type: 'bearer' });
    await verify().send({ apiKey: 'invalid' }).expect(401);
    await verify().send({ apiKey: agent.apiKey }).expect(403);
    await access(collaborator).send({ enabled: true }).expect(403);
    await access(admin).send({ enabled: true }).expect(204);
    await verify().send({ apiKey: agent.apiKey }).expect(403);
    await http()
      .patch(`/admin/fl-servers/${serverId}/config`)
      .auth(admin, { type: 'bearer' })
      .set('If-Match', `"fl-${serverId}-v1"`)
      .send({ training_enabled: true })
      .expect(200);
    await verify()
      .send({ apiKey: agent.apiKey })
      .expect(200, { agentId: agent.agentId, status: 'VALID' });
    const rotation = `/admin/fl-servers/${serverId}/rotate-key`;
    await http()
      .post(rotation)
      .auth(collaborator, { type: 'bearer' })
      .expect(403);
    const { body: rotated } = await http()
      .post(rotation)
      .auth(admin, { type: 'bearer' })
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(rotated.apiKey).not.toBe(apiKey);
    const newKey = rotated.apiKey as string;
    const stored = await flServers
      .findById(serverId)
      .select('apiKeyHash')
      .lean()
      .orFail();
    expect(stored.apiKeyHash).toBe(
      `sha256:${createHash('sha256').update(newKey).digest('hex')}`,
    );
    await verify().send({ apiKey: agent.apiKey }).expect(401);
    await verify(newKey).send({ apiKey: agent.apiKey }).expect(200);
    await http()
      .get(`/agents/${agent.agentId}/status`)
      .auth(collaborator, { type: 'bearer' })
      .expect(200, { agentId: agent.agentId, status: 'ONLINE' });
    const grants = `/admin/fl-servers/${serverId}/grants`;
    await http()
      .patch(`/admin/fl-servers/${serverId}/config`)
      .auth(admin, { type: 'bearer' })
      .set('If-Match', `"fl-${serverId}-v2"`)
      .send({ admissionMode: 'MANUAL' })
      .expect(200);
    const verifyAgent = () => verify(newKey).send({ apiKey: agent.apiKey });
    await verifyAgent().expect(403, {
      code: 'FL_GRANT_PENDING',
      message: 'Agent is awaiting manual admission by FL Server',
    });
    await http()
      .get(`/agents/${agent.agentId}/nodes`)
      .set('x-api-key', agent.apiKey)
      .expect(200);
    await http()
      .get(`/agents/${agent.agentId}`)
      .auth(collaborator, { type: 'bearer' })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          setupCompleted: true,
          controlPlaneConnectedAt: expect.any(String),
          health: { lastSubmissionAt: null },
        });
      });
    await http()
      .post(grants)
      .auth(collaborator, { type: 'bearer' })
      .send({ agentId: agent.agentId })
      .expect(403);
    await http()
      .post(grants)
      .auth(admin, { type: 'bearer' })
      .send({ agentId: agent.agentId })
      .expect(204);
    await http()
      .get(grants)
      .auth(admin, { type: 'bearer' })
      .expect(200, { agentIds: [agent.agentId] });
    await verifyAgent().expect(200);
    const report = {
      roundId: 2,
      schemaVersion: 'v1',
      timestamp: '2026-01-01T00:01:00.000Z',
      trainLoss: 0.04,
      baselineLoss: 0.06,
      mae: 0.2,
      rmse: 0.28,
    };
    const reportPath = `/agents/${agent.agentId}/training-metrics`;
    await http().post(reportPath).send(report).expect(401);
    const sendReport = () =>
      http().post(reportPath).set('x-api-key', agent.apiKey);
    await sendReport()
      .send({ ...report, mae: -1 })
      .expect(400);
    await sendReport().send(report).expect(204);
    await sendReport()
      .send({
        ...report,
        trainLoss: 0.08,
        timestamp: '2026-01-01T00:00:00.000Z',
      })
      .expect(204);
    await http()
      .get(`/agents/${agent.agentId}`)
      .auth(collaborator, { type: 'bearer' })
      .expect(200)
      .expect(({ body }) => expect(body.latestTrainingMetrics).toEqual(report));
    const setMode = (flMode: string) =>
      http()
        .patch(`/agents/${agent.agentId}/config`)
        .auth(collaborator, { type: 'bearer' })
        .send({ flMode })
        .expect(200);
    await setMode('PRIVATE');
    const localReportsPath = '/api/agents/me/local-training-metrics';
    const localCompleted = {
      status: 'completed',
      epochs: 5,
      samplesCount: 96,
      trainLoss: 0.05,
      mae: 2,
      rmse: 3,
      baseModelVersion: 'fl-r2',
      trainedAt: '2026-01-01T02:00:00.000Z',
    };
    const localSkipped = {
      status: 'skipped',
      epochs: 0,
      samplesCount: 0,
      baseModelVersion: 'fl-r2',
      trainedAt: '2026-01-02T02:00:00.000Z',
    };
    await http().post(localReportsPath).send(localSkipped).expect(401);
    for (const run of [localSkipped, localCompleted, localSkipped]) {
      await http()
        .post(localReportsPath)
        .set('x-api-key', agent.apiKey)
        .send(run)
        .expect(204);
    }
    await http()
      .get(`/agents/${agent.agentId}`)
      .auth(collaborator, { type: 'bearer' })
      .expect(200)
      .expect(({ body }) => {
        expect(body.latestFederatedTraining).toEqual(report);
        expect(body.latestLocalTraining).toEqual(localSkipped);
        expect(body.localTrainingHistory).toEqual([localSkipped, localCompleted]);
      });
    await http()
      .get(`/agents/${agent.agentId}/nodes`)
      .set('x-api-key', agent.apiKey)
      .expect(200)
      .expect(({ body }) => expect(body.flMode).toBe('PRIVATE'));
    await verifyAgent().expect(403, {
      code: 'AGENT_PRIVATE_MODE',
      message: 'Agent is configured in PRIVATE local-only mode',
    });
    await setMode('PUBLIC');
    await verifyAgent().expect(200);
    await http()
      .delete(`${grants}/${agent.agentId}`)
      .auth(admin, { type: 'bearer' })
      .expect(204);
    await verifyAgent().expect(403);
    await http()
      .put(`/users/${ownerId}/status`)
      .auth(admin, { type: 'bearer' })
      .send({ status: 'SUSPENDED' })
      .expect(200);
    await verify(newKey).send({ apiKey: agent.apiKey }).expect(401);
  });

  it('refreshes and expires the signal for a private agent polling its topology', async () => {
    const { agentId, apiKey } = (
      await http()
        .post('/agents')
        .auth(collaborator, { type: 'bearer' })
        .send({ path: firstPath, flMode: 'PRIVATE' })
        .expect(201)
    ).body as Provisioned;
    const endpoint = `/agents/${agentId}`;
    const owner = () =>
      http().get(endpoint).auth(collaborator, { type: 'bearer' });
    await http()
      .get(endpoint + '/nodes')
      .auth(collaborator, { type: 'bearer' })
      .expect(200);
    expect((await owner().expect(200)).body).toMatchObject({
      flMode: 'PRIVATE',
      setupCompleted: false,
      controlPlaneConnectedAt: null,
      signalStatus: 'WAITING',
      lastSeenAt: null,
    });

    const readTopology = () =>
      http()
        .get(endpoint + '/nodes')
        .set('x-api-key', apiKey);
    await readTopology().set('x-schema-version', 'v2').expect(200);
    const connected = (await owner().expect(200)).body as {
      controlPlaneConnectedAt: string;
    };
    expect(connected).toMatchObject({
      setupCompleted: true,
      controlPlaneConnectedAt: expect.any(String),
      signalStatus: 'CONNECTED',
      schemaVersion: 'v2',
      lastSeenAt: expect.any(String),
      health: { lastSubmissionAt: null },
    });
    const stale = new Date(
      Date.now() - config.agentTimeoutMinutes * 60_000 - 1000,
    );
    await agents.updateOne(
      { _id: agentId },
      { $set: { lastSeenAt: stale, monitoringSince: stale } },
    );
    await http()
      .get(endpoint + '/nodes')
      .set('x-api-key', 'invalid')
      .expect(401);
    expect((await owner().expect(200)).body).toMatchObject({
      signalStatus: 'DISCONNECTED',
      lastSeenAt: stale.toISOString(),
      setupCompleted: true,
    });

    await readTopology().expect(200);
    const listed = await http()
      .get('/agents')
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(listed.body.agents).toContainEqual(
      expect.objectContaining({
        agentId,
        controlPlaneConnectedAt: connected.controlPlaneConnectedAt,
        signalStatus: 'CONNECTED',
        schemaVersion: 'v2',
        lastSeenAt: expect.any(String),
        health: { status: 'DISCONNECTED', lastSubmissionAt: null },
      }),
    );
  });

  it('generates Swagger schemas and conditional responses for the FL API', () => {
    const spec = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .addBearerAuth()
        .addBearerAuth({ type: 'http', scheme: 'bearer' }, 'fl-server')
        .build(),
      { include: [FlModule] },
    );
    expect(
      spec.paths['/admin/fl-servers/{serverId}/config']?.patch,
    ).toMatchObject({
      parameters: expect.arrayContaining([
        expect.objectContaining({ name: 'If-Match', required: true }),
      ]),
      requestBody: {
        content: {
          'application/json': {
            schema: {
              properties: {
                quality_gate: {
                  properties: {
                    mode: { enum: ['ABSOLUTE', 'RATIO', 'BOTH', 'DISABLED'] },
                  },
                },
              },
            },
          },
        },
      },
      responses: { '412': expect.any(Object), '428': expect.any(Object) },
    });
    expect(
      spec.paths['/internal/fl/servers/{serverId}/config']?.get,
    ).toMatchObject({
      security: [{ 'fl-server': [] }],
      responses: { '304': { headers: { ETag: expect.any(Object) } } },
    });
    expect(
      spec.paths['/internal/fl/servers/{serverId}/heartbeat']?.post,
    ).toMatchObject({
      requestBody: {
        content: {
          'application/json': {
            schema: {
              required: [
                'appliedConfigVersion',
                'roundStatus',
                'validClientsCount',
                'modelVersion',
              ],
            },
          },
        },
      },
    });
    expect(
      spec.paths['/internal/fl/servers/{serverId}/agents/verify']?.post,
    ).toMatchObject({
      requestBody: {
        content: {
          'application/json': {
            schema: {
              properties: { apiKey: { writeOnly: true, format: 'password' } },
            },
          },
        },
      },
    });
  });

  it('normalizes jitter across agents and aggregates only each latest vote', async () => {
    const first = await provision(collaborator, [firstPath]);
    const second = await provision(collaborator, [firstPath, secondPath]);
    const thirdPath = [
      [10.78, 106.66],
      [10.7801, 106.6601],
    ];
    const third = await provision(collaborator, [firstPath, thirdPath]);
    const [nodeId] = first.managedNodes;
    await nodes.updateOne({ _id: nodeId }, { freeFlowSpeed: 40 });
    const bucket = Math.floor(Date.now() / 300_000) * 300_000;
    const generatedAt = new Date(bucket - 5 * 60_000).toISOString();
    const row = (offset: number, speedRatio: number) => ({
      ...prediction(nodeId),
      generatedAt,
      timestamp: new Date(bucket + offset).toISOString(),
      speedRatio,
    });
    const write = (agent: Provisioned, submissions: unknown[]) =>
      http()
        .post('/nodes/submissions')
        .set('x-api-key', agent.apiKey)
        .send({ submissions });
    await write(first, [
      { ...row(0, 1.4), generatedAt: new Date(bucket - 600_000).toISOString() },
    ]).expect(201);
    await write(first, [row(0, 0.3)]).expect(201);
    await write(second, [row(7_000, 0.9)]).expect(201);
    await write(third, [row(-5_000, 0.5)]).expect(201);
    const duplicates = await write(first, [
      row(0, 0.3),
      row(7_000, 0.9),
    ]).expect(400);
    expect(duplicates.body).toMatchObject({ rows: [1, 2], nodeId });
    await write(first, [
      { ...row(120_000, 0.5), generatedAt: new Date(bucket).toISOString() },
    ]).expect(400);

    const stored = app.get<Model<NodeSubmissionEntity>>(
      getModelToken(NodeSubmissionEntity.name),
    );
    const selected = await stored
      .find({ generatedAt: new Date(generatedAt) })
      .lean();
    expect(selected).toHaveLength(3);
    expect(
      selected
        .map(({ rawTimestamp }) => rawTimestamp.getTime() - bucket)
        .sort((a, b) => a - b),
    ).toEqual([-5_000, 0, 7_000]);
    expect(
      selected.every(
        (record) =>
          record.timestamp.getTime() === bucket && record.horizonMinutes === 5,
      ),
    ).toBe(true);
    const forecast = (timestamp: string | number) =>
      http().get('/map/forecast').query({ timestamp });
    const { body } = await forecast(bucket + 7_000).expect(200);
    expect(body).toMatchObject({
      resolvedTimestamp: new Date(bucket).toISOString(),
      thresholds: config.forecast.levels,
    });
    expect(body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId,
          speedRatio: 0.5,
          speedKmh: 20,
          level: 'slow',
          agentCount: 3,
          disputed: true,
          stale: false,
          horizonMinutes: 5,
          polyline: firstPath,
        }),
        expect.objectContaining({
          nodeId: second.managedNodes[1],
          level: 'no_data',
          speedKmh: null,
          agentCount: 0,
        }),
      ]),
    );
    expect(
      body.data.find((route: { nodeId: string }) => route.nodeId === nodeId)
        .spread,
    ).toBeCloseTo(0.6);
    await forecast('invalid').expect(400);
  });

  it('keeps IDs on mixed retries and updates road metadata for shared nodes', async () => {
    const first = await provision(collaborator, [firstPath, secondPath]);
    const [nodeId, anotherNode] = first.managedNodes;
    const another = await provision(collaborator, [
      firstPath,
      [
        [10.79, 106.7],
        [10.7901, 106.7001],
      ],
    ]);
    const route = `/agents/${first.agentId}/nodes`;
    const patch = (speed: number) =>
      http()
        .patch(`${route}/${nodeId}`)
        .auth(collaborator, { type: 'bearer' })
        .send({ freeFlowSpeed: speed });
    const firstVersion = (await patch(40).expect(200)).body
      .freeFlowVersion as number;
    expect((await patch(40).expect(200)).body.freeFlowVersion).toBe(
      firstVersion,
    );
    expect((await patch(50).expect(200)).body.freeFlowVersion).toBe(
      firstVersion + 1,
    );
    const saved = await nodes.findById(nodeId).lean().orFail();
    const editedPath = [...firstPath, [10.7712, 106.6572]];
    const edit = () =>
      http().patch(`${route}/${nodeId}`).auth(collaborator, { type: 'bearer' });
    await edit().send({ path: editedPath, freeFlowSpeed: 0 }).expect(400);
    await edit()
      .send({ path: editedPath, freeFlowSpeed: 54.5 })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          coordinates: editedPath,
          freeFlowSpeed: 54.5,
          freeFlowVersion: firstVersion + 2,
        });
        expect(body.h3Cells).toEqual(expect.arrayContaining(saved.h3Cells));
      });

    const nodesFromMachine = (
      await http()
        .get(`/agents/${another.agentId}/nodes`)
        .set('x-api-key', another.apiKey)
        .expect(200)
    ).body.nodes;
    expect(nodesFromMachine).toContainEqual(
      expect.objectContaining({
        nodeId,
        freeFlowSpeed: 54.5,
        freeFlowVersion: firstVersion + 2,
      }),
    );
    await http().get(route).set('x-api-key', another.apiKey).expect(403);
    await http().get(route).auth(collaborator, { type: 'bearer' }).expect(200);

    const submit = (...ids: string[]) =>
      http()
        .post('/nodes/submissions')
        .set('x-api-key', first.apiKey)
        .send({ submissions: ids.map(prediction) });
    const original = (await submit(nodeId).expect(201)).body;
    const mixed = (await submit(nodeId, anotherNode).expect(201)).body;
    expect(mixed).toEqual({
      duplicates: 1,
      submissionIds: [original.submissionIds[0], expect.any(String)],
    });
    const oldHeartbeat = new Date(Date.now() - 600_000);
    await agents.updateOne(
      { _id: first.agentId },
      {
        $set: {
          [`lastSubmissions.${nodeId}`]: oldHeartbeat,
          [`lastSubmissions.${anotherNode}`]: oldHeartbeat,
        },
      },
    );
    expect((await submit(nodeId, anotherNode).expect(201)).body).toEqual({
      ...mixed,
      duplicates: 2,
    });
    const stored = app.get<Model<NodeSubmissionEntity>>(
      getModelToken(NodeSubmissionEntity.name),
    );
    expect(await stored.countDocuments()).toBe(2);
    const { lastSubmissions } = await agents
      .findById(first.agentId)
      .lean()
      .orFail();
    for (const id of [nodeId, anotherNode]) {
      expect(lastSubmissions?.[id]?.getTime()).toBeGreaterThan(
        oldHeartbeat.getTime(),
      );
    }
  });

  it('uses recency weights, rejects obsolete free-flow versions, and resolves ties consistently', async () => {
    const first = await provision(collaborator, [firstPath]);
    const second = await provision(collaborator, [firstPath, secondPath]);
    const [nodeId] = first.managedNodes;
    const stored = app.get<Model<NodeSubmissionEntity>>(
      getModelToken(NodeSubmissionEntity.name),
    );
    await storage.query('DROP INDEX submissions_identity');
    const bucket = new Date(Math.floor(Date.now() / 300_000) * 300_000);
    const now = bucket.getTime();
    const record = (
      id: string,
      agentId: string,
      speedRatio: number,
      age: number,
      freeFlowVersion = 1,
    ) => ({
      ...prediction(nodeId),
      _id: id,
      agentId,
      speedRatio,
      freeFlowVersion,
      timestamp: bucket,
      rawTimestamp: bucket,
      generatedAt: new Date(now - age * 60_000),
      horizonMinutes: age,
    });
    await stored.create([
      record('first-older', first.agentId, 0.1, 10),
      record('first-a', first.agentId, 0.2, 5),
      record('first-z', first.agentId, 0.8, 5),
      record('second-fresh', second.agentId, 0.4, 15),
    ]);
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const map = () =>
        http().get('/map/forecast').query({ timestamp: now, nodeIds: nodeId });
      const result = (await map().expect(200)).body.data[0];
      expect(result.speedRatio).toBeCloseTo((0.8 * 0.75 + 0.4 * 0.5) / 1.25);
      expect(result).toMatchObject({
        agentCount: 2,
        horizonMinutes: 5,
        disputed: true,
        speedKmh: null,
      });
      await stored.create(
        record('second-obsolete', second.agentId, 0.1, 10, 2),
      );
      expect((await map().expect(200)).body.data[0]).toMatchObject({
        speedRatio: 0.8,
        agentCount: 1,
      });
      spy.mockReturnValue(now + 31 * 60_000);
      expect((await map().expect(200)).body.data[0]).toMatchObject({
        speedRatio: 0.8,
        agentCount: 1,
        stale: true,
      });
    } finally {
      spy.mockRestore();
    }
  });


  it('provisions named agents with directional connections between resolved nodes', async () => {
    const bearer = { type: 'bearer' } as const;
    const existing = await provision(collaborator, [firstPath]);
    const request = {
      name: ' Roadside unit ',
      description: 'North entrance',
      paths: [firstPath, secondPath, firstPath],
      connections: [
        { source: 0, target: 1 },
        { source: 2, target: 1 },
        { source: 0, target: 2 },
      ],
    };
    await http()
      .post('/agents')
      .auth(collaborator, bearer)
      .send({ ...request, connections: [{ source: 0, target: 3 }] })
      .expect(400);
    const { body } = await http()
      .post('/agents')
      .auth(collaborator, bearer)
      .send(request)
      .expect(201);
    const { agentId, managedNodes } = body as Provisioned;
    const [source, target] = managedNodes;
    expect(source).toBe(existing.managedNodes[0]);
    expect(managedNodes).toHaveLength(2);
    const topology = () =>
      http().get(`/topology/agents/${agentId}`).auth(collaborator, bearer);
    expect((await topology().expect(200)).body.connections).toEqual([
      { source, target },
    ]);
    expect(
      (
        await http()
          .get(`/agents/${agentId}`)
          .auth(collaborator, bearer)
          .expect(200)
      ).body,
    ).toMatchObject({ name: 'Roadside unit', description: 'North entrance' });
    await http()
      .delete(`/topology/agents/${agentId}/nodes/${target}`)
      .auth(collaborator, bearer)
      .expect(200);
    expect((await topology().expect(200)).body.connections).toBeUndefined();
  });

  it('persists draft topology incrementally, reserves quota and issues a key only on activation', async () => {
    const owner = (request: ReturnType<ReturnType<typeof http>['get']>) =>
      request.auth(collaborator, { type: 'bearer' });
    const { body: draft } = await owner(http().post('/agents'))
      .send({ name: 'Workshop', description: 'North entrance' })
      .expect(201);
    const agentId = draft.agentId as string;
    const endpoint = `/agents/${agentId}`;
    expect(draft).toEqual({ agentId, status: 'DRAFT' });
    expect(
      await agents.findById(agentId).select('+apiKeyHash').lean(),
    ).not.toHaveProperty('apiKeyHash');

    await owner(http().post('/agents'))
      .send({ name: ' workshop ' })
      .expect(409);
    await owner(http().get('/agents/stats'))
      .expect(200)
      .expect(({ body }) => expect(body.quotaUsed).toBe(1));
    await owner(http().put(endpoint + '/status'))
      .send({ enabled: true })
      .expect(409);
    const activate = () =>
      owner(http().put(endpoint + '/status')).send({
        status: 'WAITING_FOR_DATA',
      });
    await activate().expect(409);

    const first = await provision(collaborator, [firstPath]);
    const [source] = first.managedNodes;
    await owner(http().post(endpoint + '/nodes'))
      .send({ name: 'Existing road', path: firstPath, freeFlowSpeed: 42 })
      .expect(201, {
        name: 'Existing road',
        id: 'node_0',
        nodeId: source,
        matched: true,
      });
    const { body: targetNode } = await owner(http().post(endpoint + '/nodes'))
      .send({ name: 'New road', path: secondPath, freeFlowSpeed: 55.5 })
      .expect(201);
    const target = targetNode.nodeId as string;
    expect(targetNode.matched).toBe(false);

    const edge = { source, target, twoWay: true };
    for (let attempt = 0; attempt < 2; attempt++) {
      await owner(http().post(endpoint + '/connections'))
        .send(edge)
        .expect(201, {
          connections: [
            { source, target },
            { source: target, target: source },
          ],
        });
    }
    const indexedTopology = {
      nodes: {
        0: { id: source, name: 'Existing road' },
        1: { id: target, name: 'New road' },
      },
      edge_index: [
        [0, 1],
        [1, 0],
      ],
    };
    await owner(http().get(endpoint + '/nodes')).expect(200, {
      agentId,
      topology: indexedTopology,
      flMode: 'PUBLIC',
      localTrainingEpochs: 5,
      localTrainingCron: '0 3 * * *',
      autoLocalTrainEnabled: true,
      localTraining: { enforceMinBuckets: true, minTrainingBuckets: 96 },
      schemaVersion: 'v1',
      nodes: [
        {
          id: 'node_0',
          name: 'Existing road',
          nodeId: source,
          matched: true,
          coordinates: firstPath,
          freeFlowSpeed: 42,
          freeFlowVersion: 1,
        },
        {
          ...targetNode,
          coordinates: secondPath,
          freeFlowSpeed: 55.5,
          freeFlowVersion: 1,
        },
      ],
      connections: [
        { source, target },
        { source: target, target: source },
      ],
    });
    expect(await nodes.findById(source).lean()).not.toHaveProperty(
      'freeFlowSpeed',
    );
    const { body: activated } = await activate().expect(200);
    expect(await nodes.findById(source).lean()).toMatchObject({
      freeFlowSpeed: 42,
      freeFlowVersion: 2,
    });
    expect(activated).toMatchObject({
      agentId,
      topology: indexedTopology,
      status: 'WAITING_FOR_DATA',
      managedNodes: [source, target],
      connections: [
        { source, target },
        { source: target, target: source },
      ],
    });
    await activate().expect(409);
    await owner(http().delete(endpoint)).expect(409);
    await owner(http().get(endpoint + '/status')).expect(200, {
      agentId,
      status: 'WAITING_FOR_DATA',
    });
    await owner(http().delete(endpoint + '/connections'))
      .send({ source, target })
      .expect(200, { connections: [{ source: target, target: source }] });
    await owner(http().post(endpoint + '/connections'))
      .send(edge)
      .expect(201);
    await http()
      .post('/nodes/submissions')
      .set('x-api-key', activated.apiKey as string)
      .send({ submissions: [prediction(source)] })
      .expect(201);
    await owner(http().get(endpoint + '/status')).expect(200, {
      agentId,
      status: 'ONLINE',
    });
    await owner(http().delete(endpoint + '/connections'))
      .send({ source, target })
      .expect(409);
  });

  it('normalizes a stored UUID-only topology while keeping its node indexes', async () => {
    const {
      agentId,
      managedNodes: [first, second],
    } = await provision(collaborator, [firstPath, secondPath]);
    await agents.updateOne(
      { _id: agentId },
      {
        $set: {
          topology: { nodes: { 0: second, 1: first }, edge_index: [[1], [0]] },
          nodeAliases: [{ id: 'node_0', nodeId: first, name: 'North Road' }],
        },
      },
    );
    const response = await http()
      .get(`/topology/agents/${agentId}`)
      .auth(collaborator, { type: 'bearer' })
      .expect(200);
    expect(response.body.topology).toEqual({
      nodes: {
        0: { id: second, name: '' },
        1: { id: first, name: 'North Road' },
      },
      edge_index: [[1], [0]],
    });
    const { body: registration } = await http()
      .post(`/agents/${agentId}/routes`)
      .auth(collaborator, { type: 'bearer' })
      .send({
        path: [
          [10.779, 106.661],
          [10.7791, 106.6611],
        ],
        nodeName: 'West Road',
      })
      .expect(200);
    const third = (registration as Registration).managedNodes[2];
    const updated = await http()
      .get(`/topology/agents/${agentId}`)
      .auth(collaborator, { type: 'bearer' })
      .expect(200);
    expect(updated.body.topology).toEqual({
      nodes: {
        0: { id: second, name: '' },
        1: { id: first, name: 'North Road' },
        2: { id: third, name: 'West Road' },
      },
      edge_index: [[1], [0]],
    });
  });

  it('cancels drafts and discards pending shared coverage without deleting shared nodes', async () => {
    config.topology.resolution = 12;
    const bearer = { type: 'bearer' } as const;
    const [shared] = (await provision(collaborator, [firstPath])).managedNodes;
    const original = await nodes.findById(shared).lean().orFail();
    const { body } = await http()
      .post('/agents')
      .auth(collaborator, bearer)
      .send({ name: 'Draft' })
      .expect(201);
    const endpoint = `/agents/${body.agentId as string}`;
    const extension = [...firstPath, [10.7712, 106.6572]];
    await http()
      .post(endpoint + '/nodes')
      .auth(collaborator, bearer)
      .send({ name: 'Shared extension', path: extension })
      .expect(201);
    await http()
      .get(endpoint + '/nodes')
      .auth(collaborator, bearer)
      .expect(200)
      .expect(({ body: topology }) =>
        expect(topology.nodes).toEqual([
          expect.objectContaining({ coordinates: extension, nodeId: shared }),
        ]),
      );
    await http().delete(endpoint).auth(admin, bearer).expect(403);
    const { body: created } = await http()
      .post(endpoint + '/nodes')
      .auth(collaborator, bearer)
      .send({ name: 'New road', path: secondPath })
      .expect(201);
    await http().delete(endpoint).auth(collaborator, bearer).expect(204);
    await http()
      .get(endpoint + '/nodes')
      .auth(collaborator, bearer)
      .expect(404);
    expect(await nodes.exists({ _id: created.nodeId as string })).toBeNull();
    expect((await nodes.findById(shared).lean().orFail()).h3Cells).toEqual(
      original.h3Cells,
    );
    const { body: recreated } = await http()
      .post('/agents')
      .auth(collaborator, bearer)
      .send({ name: 'Draft' })
      .expect(201);
    const recreatedEndpoint = `/agents/${recreated.agentId as string}`;
    await http()
      .post(recreatedEndpoint + '/nodes')
      .auth(collaborator, bearer)
      .send({ name: 'Shared extension', path: extension })
      .expect(201);
    await http()
      .put(recreatedEndpoint + '/status')
      .auth(collaborator, bearer)
      .send({ status: 'WAITING_FOR_DATA' })
      .expect(200);
    expect((await nodes.findById(shared).lean().orFail()).h3Cells).toHaveLength(
      original.h3Cells.length + 1,
    );
  });

  it('keeps per-agent node names when paths share a graph node and saves both directions', async () => {
    const bearer = { type: 'bearer' } as const;
    const existing = await provision(collaborator, [firstPath]);
    const nodes = [
      { id: 'node_0', name: ' North ', path: firstPath },
      { id: 'node_1', name: 'South', path: secondPath },
      { id: 'node_3', name: 'North alternate', path: firstPath },
    ];
    const connections = [
      { source: 0, target: 1 },
      { source: 1, target: 0 },
    ];
    const create = () => http().post('/agents').auth(collaborator, bearer);
    await create()
      .send({ nodes: [nodes[0], { ...nodes[1], id: 'node_0' }] })
      .expect(400);
    await create()
      .send({ nodes: [{ ...nodes[0], name: ' ' }] })
      .expect(400);
    const { body } = await create().send({ nodes, connections }).expect(201);
    const {
      agentId,
      managedNodes: [source, target],
    } = body as Provisioned;
    expect(source).toBe(existing.managedNodes[0]);
    const topology = (id: string) =>
      http().get(`/topology/agents/${id}`).auth(collaborator, bearer);
    expect((await topology(agentId).expect(200)).body).toMatchObject({
      connections: [
        { source, target },
        { source: target, target: source },
      ],
      nodeAliases: [
        { id: 'node_0', name: 'North', nodeId: source },
        { id: 'node_1', name: 'South', nodeId: target },
        { id: 'node_3', name: 'North alternate', nodeId: source },
      ],
    });
    expect(
      (await topology(existing.agentId).expect(200)).body.nodeAliases,
    ).toBeUndefined();
    const forecast = () =>
      http().get('/map/forecast').query({ nodeIds: source });
    await forecast()
      .expect(200)
      .expect(({ body: result }) => {
        expect(result.data).toMatchObject([{ nodeName: 'North alternate' }]);
      });
    const rename = (id: string) =>
      http().patch(`/agents/${id}/nodes/${source}`).auth(collaborator, bearer);
    await rename(agentId).send({ nodeName: '   ' }).expect(400);
    await rename(agentId)
      .send({ nodeName: ' North entrance ' })
      .expect(200)
      .expect(({ body: result }) =>
        expect(result.nodeName).toBe('North entrance'),
      );
    await rename(existing.agentId)
      .send({ nodeName: 'Original road' })
      .expect(200);
    expect(
      (await topology(agentId).expect(200)).body.nodeAliases,
    ).toContainEqual({ id: 'node_3', name: 'North entrance', nodeId: source });
    await forecast()
      .expect(200)
      .expect(({ body: result }) => {
        expect(result.data).toMatchObject([{ nodeName: 'Original road' }]);
      });
    await http()
      .delete(`/topology/agents/${agentId}/nodes/${source}`)
      .auth(collaborator, bearer)
      .expect(200);
    const after = (await topology(agentId).expect(200)).body;
    expect(after.nodeAliases).toEqual([
      { id: 'node_1', name: 'South', nodeId: target },
    ]);
    expect(after.connections).toBeUndefined();
  });

  it('registers uploaded paths and their names in one batch', async () => {
    const first = await provision(collaborator, [firstPath]);
    const thirdPath = [
      [10.779, 106.661],
      [10.7791, 106.6611],
    ];
    const { body } = await http()
      .post(`/agents/${first.agentId}/routes`)
      .auth(collaborator, { type: 'bearer' })
      .send({
        nodes: [
          { nodeName: ' South ', path: secondPath },
          { nodeName: 'West', path: thirdPath, freeFlowSpeed: 45.5 },
        ],
      })
      .expect(200);
    const [original, south, west] = (body as Registration).managedNodes;
    const { body: saved } = await http()
      .get(`/agents/${first.agentId}/nodes`)
      .set('x-api-key', first.apiKey)
      .expect(200);
    expect(saved.nodes).toMatchObject([
      { nodeId: original, name: original },
      { nodeId: south, name: 'South', coordinates: secondPath },
      {
        nodeId: west,
        name: 'West',
        coordinates: thirdPath,
        freeFlowSpeed: 45.5,
      },
    ]);
  });

  it('allows signed-in users and admins to look up a road with valid coordinates', async () => {
    const bearer = { type: 'bearer' } as const;
    const lookup = (lat: number | string, lng: number) =>
      http().get('/topology/snap-to-road').query({ lat, lng });
    const segment = {
      path: [
        [10.1, 106.1],
        [10.2, 106.2],
      ] as [number, number][],
      freeFlowSpeed: 60,
    };
    const snap = vi
      .spyOn(app.get(TomtomService), 'snapToNearestRoad')
      .mockResolvedValue(segment);
    await lookup(10.1, 106.1).expect(401);
    await lookup(91, 106.1).auth(collaborator, bearer).expect(400);
    await lookup('', 106.1).auth(admin, bearer).expect(400);
    expect(snap).not.toHaveBeenCalled();
    await lookup(10.1, 106.1)
      .auth(collaborator, bearer)
      .expect(200, segment.path);
    await lookup(10.1, 106.1)
      .query({ details: 'true' })
      .auth(admin, bearer)
      .expect(200, segment);
    expect(snap).toHaveBeenCalledTimes(2);
    expect(snap).toHaveBeenCalledWith(10.1, 106.1);
  });

  it('reports user and active subscription counts only to admins', async () => {
    const bearer = { type: 'bearer' } as const;
    const addUser = async (status: UserStatus) => {
      const userId = randomUUID();
      await users.create({
        _id: userId,
        email: `${userId}@example.com`,
        role: UserRole.USER,
        status,
      });
      return userId;
    };
    const subscriptions = app.get<Model<SubscriptionEntity>>(
      getModelToken(SubscriptionEntity.name),
    );
    const addPlan = (
      userId: string,
      plan: SubscriptionPlan,
      status: SubscriptionStatus,
      expiresAt: Date | null = null,
    ) =>
      subscriptions.create({
        _id: randomUUID(),
        userId,
        plan,
        status,
        expiresAt,
        maxAgentsAllowed: plan === SubscriptionPlan.FREE ? 1 : 10,
      });

    await setLegacyRole();
    await addPlan(ownerId, SubscriptionPlan.FREE, SubscriptionStatus.ACTIVE);
    await addPlan(ownerId, SubscriptionPlan.PLUS, SubscriptionStatus.PENDING);
    await addPlan(
      await addUser(UserStatus.ACTIVE),
      SubscriptionPlan.PLUS,
      SubscriptionStatus.ACTIVE,
    );
    await addPlan(
      await addUser(UserStatus.SUSPENDED),
      SubscriptionPlan.PLUS,
      SubscriptionStatus.ACTIVE,
    );
    await addPlan(
      await addUser(UserStatus.ACTIVE),
      SubscriptionPlan.FREE,
      SubscriptionStatus.ACTIVE,
      new Date(0),
    );
    const stats = () => http().get('/admin/stats/users');
    await stats().expect(401);
    await stats().auth(collaborator, bearer).expect(403);
    await stats()
      .auth(admin, bearer)
      .expect(200, { totalUsers: 4, freeUsers: 1, plusUsers: 1 });
  });

  it('reports system-wide health and counts nodes once through an admin-only GET', async () => {
    const bearer = { type: 'bearer' } as const;
    const healthy = await provision(collaborator, [firstPath]);
    const disconnected = await provision(collaborator, [firstPath, secondPath]);
    const paused = await provision();
    const stale = new Date(
      Date.now() - (config.agentTimeoutMinutes + 1) * 60_000,
    );
    await agents.updateOne(
      { _id: disconnected.agentId },
      { $set: { monitoringSince: stale } },
    );
    await agents.updateOne(
      { _id: paused.agentId },
      { $set: { status: AgentStatus.PAUSED } },
    );
    await http()
      .post('/nodes/submissions')
      .set('x-api-key', healthy.apiKey)
      .send({ submissions: [prediction(healthy.managedNodes[0])] })
      .expect(201);
    const stats = () => http().get('/admin/stats/topology');
    await stats().expect(401);
    await stats().auth(collaborator, bearer).expect(403);
    await stats()
      .auth(admin, bearer)
      .expect(200, {
        totalAgents: 3,
        enabledAgents: 2,
        totalNodes: 3,
        health: {
          HEALTHY: 1,
          DEGRADED: 0,
          DISCONNECTED: 1,
          WAITING: 0,
          INACTIVE: 1,
          UNCONFIGURED: 0,
        },
      });
    await http().post('/admin/stats/topology').auth(admin, bearer).expect(404);
  });

  it('normalizes legacy roles and reports password capability without sending credentials', async () => {
    await setLegacyRole();
    const bearer = { type: 'bearer' } as const;
    const local = await http()
      .get('/users/me')
      .auth(collaborator, bearer)
      .expect(200);
    expect(local.body).toMatchObject({ role: 'USER', hasLocalPassword: true });
    expect(local.body.passwordHash).toBeUndefined();
    const callback = await googleCallback('google-new-code').expect(200);
    const google = await http()
      .get('/users/me')
      .auth(callback.body.access_token as string, bearer)
      .expect(200);
    expect(google.body).toMatchObject({
      role: 'USER',
      hasLocalPassword: false,
    });
    const list = await http().get('/users').auth(admin, bearer).expect(200);
    expect(list.body.users).toContainEqual(
      expect.objectContaining({ userId: ownerId, role: 'USER' }),
    );
    await provision();
    await http().get('/agents/health').auth(collaborator, bearer).expect(200, {
      HEALTHY: 0,
      DEGRADED: 0,
      DISCONNECTED: 0,
      WAITING: 1,
      INACTIVE: 0,
      UNCONFIGURED: 0,
    });
    await http().get('/agents/health').auth(admin, bearer).expect(403);
  });

  it('issues a key only after topology commits, including recovery for an old empty agent', async () => {
    const bearer = { type: 'bearer' } as const;
    await http().post('/agents').auth(collaborator, bearer).expect(400);
    expect(await agents.countDocuments()).toBe(0);
    const audit = vi
      .spyOn(app.get(AuditService), 'append')
      .mockRejectedValueOnce(new Error('audit failed'));
    try {
      await http()
        .post('/agents')
        .auth(collaborator, bearer)
        .send({ paths: [firstPath] })
        .expect(500);
    } finally {
      audit.mockRestore();
    }
    expect(await agents.countDocuments()).toBe(0);
    expect(await nodes.countDocuments()).toBe(0);
    const entry = await provision(collaborator, [firstPath]);
    await http()
      .post('/agents')
      .auth(collaborator, bearer)
      .send({ paths: [firstPath] })
      .expect(409);
    expect(await agents.countDocuments()).toBe(1);

    const oldId = randomUUID();
    const apiKey = `bktraffic_agent_${oldId}.${randomBytes(32).toString('base64url')}`;
    await agents.create({
      _id: oldId,
      ownerId,
      apiKeyHash: 'sha256:' + createHash('sha256').update(apiKey).digest('hex'),
      managedNodes: [],
    });
    await register({ agentId: oldId, apiKey, managedNodes: [] }, [
      secondPath,
    ]).expect(401);
    await http()
      .post(`/agents/${oldId}/rotate-key`)
      .auth(collaborator, bearer)
      .expect(404);
    const recovered = (
      await http()
        .post(`/agents/${oldId}/routes`)
        .auth(collaborator, bearer)
        .send({ paths: [secondPath] })
        .expect(200)
    ).body as Provisioned;
    expect(recovered).toMatchObject({
      agentId: oldId,
      apiKey: expect.any(String),
      managedNodes: [expect.any(String)],
    });
    expect(recovered.apiKey).not.toBe(apiKey);
    expect(entry.managedNodes).toHaveLength(1);
    const thirdPath = [
      [10.781, 106.665],
      [10.7811, 106.6651],
    ];
    const extended = await http()
      .post(`/agents/${oldId}/routes`)
      .auth(collaborator, bearer)
      .send({ paths: [thirdPath] })
      .expect(200);
    expect(extended.body).toEqual({
      agentId: oldId,
      managedNodes: [recovered.managedNodes[0], expect.any(String)],
    });
  });

  it('tracks accepted node submissions independently, expires them and rolls back heartbeat on a failed write', async () => {
    const bearer = { type: 'bearer' } as const;
    const first = await provision(collaborator, [firstPath, secondPath]);
    const thirdPath = [
      [10.781, 106.665],
      [10.7811, 106.6651],
    ];
    const other = await provision(collaborator, [firstPath, thirdPath]);
    const [shared, sibling] = first.managedNodes;
    const stale = new Date(
      Date.now() - (config.agentTimeoutMinutes + 1) * 60_000,
    );
    await agents.updateMany({}, { $set: { monitoringSince: stale } });
    const details = async (id: string) =>
      (await http().get(`/agents/${id}`).auth(collaborator, bearer).expect(200))
        .body;
    const submit = (key: string, ...ids: string[]) =>
      http()
        .post('/nodes/submissions')
        .set('x-api-key', key)
        .send({
          submissions: ids.map((id) => ({
            ...prediction(id),
            timestamp: new Date(timestamp),
            generatedAt: new Date(prediction(id).generatedAt),
          })),
        });

    expect(await details(first.agentId)).toMatchObject({
      health: { status: 'DISCONNECTED', lastSubmissionAt: null },
    });
    await submit(first.apiKey, shared, randomUUID()).expect(403);
    expect(await details(first.agentId)).toMatchObject({
      health: { lastSubmissionAt: null },
    });

    const audit = vi
      .spyOn(app.get(AuditService), 'append')
      .mockRejectedValueOnce(new Error('audit failure'));
    try {
      await submit(first.apiKey, shared).expect(500);
    } finally {
      audit.mockRestore();
    }
    expect(await details(first.agentId)).toMatchObject({
      health: { lastSubmissionAt: null },
    });

    await submit(first.apiKey, shared).expect(201);
    expect(await details(other.agentId)).toMatchObject({
      health: { status: 'DISCONNECTED' },
    });
    expect(await details(first.agentId)).toMatchObject({
      health: {
        status: 'DEGRADED',
        nodes: [
          {
            nodeId: shared,
            status: 'HEALTHY',
            lastSubmissionAt: expect.any(String),
          },
          { nodeId: sibling, status: 'NO_SIGNAL', lastSubmissionAt: null },
        ],
      },
    });
    await submit(first.apiKey, sibling).expect(201);
    expect(await details(first.agentId)).toMatchObject({
      health: { status: 'HEALTHY' },
    });
    const page = await http()
      .get('/agents')
      .auth(collaborator, bearer)
      .expect(200);
    expect(page.body.agents).toContainEqual(
      expect.objectContaining({
        agentId: first.agentId,
        health: { status: 'HEALTHY', lastSubmissionAt: expect.any(String) },
      }),
    );
    await http()
      .delete(`/topology/agents/${first.agentId}/nodes/${shared}`)
      .auth(collaborator, bearer)
      .expect(200);
    expect(
      (await agents.findById(first.agentId).lean())?.lastSubmissions?.[shared],
    ).toBeUndefined();
    await agents.updateOne(
      { _id: first.agentId },
      { $set: { [`lastSubmissions.${sibling}`]: stale } },
    );
    expect(await details(first.agentId)).toMatchObject({
      health: { status: 'DISCONNECTED' },
    });
  });

  it('lists agents by scope and pauses machine access without releasing quota', async () => {
    const bearer = { type: 'bearer' } as const;
    await users.updateOne({ _id: ownerId }, { maxAgentsAllowed: 1 });
    const entry = await provision();
    const [nodeId] = entry.managedNodes;

    const { body: other } = await googleCallback('google-new-code').expect(200);
    const otherToken = other.access_token as string;
    await http()
      .get('/agents')
      .auth(otherToken, bearer)
      .expect(200, { agents: [], nextCursor: null });
    const detail = `/agents/${entry.agentId}`;
    await http().get(detail).auth(otherToken, bearer).expect(404);
    await http()
      .put(detail + '/status')
      .auth(otherToken, bearer)
      .send({ enabled: false })
      .expect(404);
    const page = await http().get('/agents').auth(admin, bearer).expect(200);
    expect(page.body).toEqual({
      agents: [
        {
          agentId: entry.agentId,
          ownerId,
          flMode: 'PUBLIC',
          autoLocalTrainEnabled: true,
          localTraining: { enforceMinBuckets: true, minTrainingBuckets: 96 },
          localTrainingCron: '0 3 * * *',
          localTrainingEpochs: 5,
          status: 'ONLINE',
          nodeCount: 1,
          schemaVersion: 'v1',
          setupCompleted: false,
          controlPlaneConnectedAt: null,
          signalStatus: 'WAITING',
          lastSeenAt: null,
          health: { status: 'WAITING', lastSubmissionAt: null },
        },
      ],
      nextCursor: null,
    });

    await http()
      .put(detail + '/status')
      .auth(collaborator, bearer)
      .send({ enabled: 'false' })
      .expect(400);
    await http()
      .put(detail + '/status')
      .auth(collaborator, bearer)
      .send({ enabled: false })
      .expect(200, { agentId: entry.agentId, status: 'PAUSED' });
    await http().get('/agents/stats').auth(collaborator, bearer).expect(200, {
      totalAgents: 1,
      enabledAgents: 0,
      quotaUsed: 1,
      managedNodes: 1,
      maxAgentsAllowed: 1,
    });
    await http().get('/agents/stats').auth(otherToken, bearer).expect(200, {
      totalAgents: 0,
      enabledAgents: 0,
      quotaUsed: 0,
      managedNodes: 0,
      maxAgentsAllowed: 1,
    });

    await http()
      .post('/agents')
      .auth(collaborator, bearer)
      .send({ paths: [firstPath] })
      .expect(403);
    await register(entry).expect(401);
    const submit = () =>
      http()
        .post('/nodes/submissions')
        .set('x-api-key', entry.apiKey)
        .send({ submissions: [prediction(nodeId)] });
    await submit().expect(401);

    await http()
      .put(detail + '/status')
      .auth(admin, bearer)
      .send({ enabled: true })
      .expect(200, { agentId: entry.agentId, status: 'OFFLINE' });
    await submit().expect(201);
    await http()
      .put(detail + '/status')
      .auth(admin, bearer)
      .send({ enabled: false })
      .expect(200);
    await http()
      .put(`/users/${ownerId}/status`)
      .auth(admin, bearer)
      .send({ status: 'SUSPENDED' })
      .expect(200);
    await http()
      .put(detail + '/status')
      .auth(admin, bearer)
      .send({ enabled: true })
      .expect(409);
  });

  it('lets admins create and list user accounts without exposing credentials', async () => {
    const bearer = { type: 'bearer' } as const;
    const payload = { email: '  NEW@EXAMPLE.COM  ', password: 'abc123' };
    await http()
      .post('/users')
      .auth(collaborator, bearer)
      .send(payload)
      .expect(403);
    await http().get('/users').auth(collaborator, bearer).expect(403);
    await http()
      .post('/users')
      .auth(admin, bearer)
      .send({ ...payload, role: 'ADMIN' })
      .expect(400);
    const created = await http()
      .post('/users')
      .auth(admin, bearer)
      .send(payload)
      .expect(201);
    const expected = {
      userId: expect.any(String),
      email: 'new@example.com',
      role: 'USER',
      status: 'ACTIVE',
      displayName: null,
      maxAgentsAllowed: 1,
    };
    expect(created.body).toEqual(expected);
    await http().post('/users').auth(admin, bearer).send(payload).expect(409);
    const { body: tokens } = await login('new@example.com', payload.password);
    const profile = await http()
      .get('/users/me')
      .auth(tokens.access_token as string, { type: 'bearer' })
      .expect(200);
    expect(profile.body).toEqual({ ...expected, hasLocalPassword: true });
  });

  it('rotates the key, transfers a node and revokes submission access on removal', async () => {
    const original = await provision();
    const destination = await provision();
    const bearer = { type: 'bearer' } as const;
    const originalNodes = (await register(original).expect(200))
      .body as Registration;
    const nodeId = originalNodes.managedNodes.at(-1)!;
    const path = `/topology/agents/${original.agentId}/nodes/${nodeId}`;
    const { body: rotated } = await http()
      .post(`/agents/${original.agentId}/rotate-key`)
      .auth(collaborator, bearer)
      .expect(200);
    const submit = (apiKey: string) =>
      http()
        .post('/nodes/submissions')
        .set('x-api-key', apiKey)
        .send({ submissions: [prediction(nodeId)] });

    await submit(original.apiKey).expect(401);
    await submit(rotated.apiKey as string).expect(201);
    await http()
      .post(path + '/transfer')
      .auth(collaborator, bearer)
      .send({ toAgentId: destination.agentId })
      .expect(403);
    await http()
      .post(path + '/transfer')
      .auth(admin, bearer)
      .send({ toAgentId: destination.agentId })
      .expect(200);
    await submit(rotated.apiKey as string).expect(403);
    await submit(destination.apiKey).expect(201);
    await http()
      .delete(`/topology/agents/${destination.agentId}/nodes/${nodeId}`)
      .auth(collaborator, bearer)
      .expect(200);
    await submit(destination.apiKey).expect(403);
    expect(await nodes.exists({ _id: nodeId })).toBeNull();
  });

  it('allows public registration with the default user role and quota', async () => {
    const email = 'new-user@example.com';
    const payload = { email: ' New-User@Example.com ', password: 'abc123' };
    await http()
      .post('/auth/register')
      .send({ ...payload, role: 'ADMIN', maxAgentsAllowed: 10 })
      .expect(400);
    for (const invalid of ['ab123', 'abcdef', '123456']) {
      await http()
        .post('/auth/register')
        .send({ ...payload, password: invalid })
        .expect(400);
    }
    const { body } = await http()
      .post('/auth/register')
      .send(payload)
      .expect(201);
    expect(body).toEqual({
      userId: expect.any(String),
      email,
      displayName: null,
      role: UserRole.USER,
      status: 'ACTIVE',
      maxAgentsAllowed: 1,
    });
    await http().post('/auth/register').send(payload).expect(409);
    const { body: tokens } = await login(email, payload.password);
    const profile = await http()
      .get('/users/me')
      .auth(tokens.access_token as string, { type: 'bearer' })
      .expect(200);
    expect(profile.body).toEqual({ ...body, hasLocalPassword: true });
    const subscriptions = await http()
      .get('/users/me/subscriptions/current')
      .auth(tokens.access_token as string, { type: 'bearer' })
      .expect(200);
    expect(subscriptions.body.active).toMatchObject({
      plan: SubscriptionPlan.FREE,
      status: SubscriptionStatus.ACTIVE,
      maxAgentsAllowed: 1,
    });
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: email, subject: 'Welcome to BKTraffic' }),
    );
  });

  it('uses the same new password requirements for admin creation and authenticated changes', async () => {
    const bearer = { type: 'bearer' } as const;
    const create = (password: string) =>
      http()
        .post('/users')
        .auth(admin, bearer)
        .send({ email: 'operator@example.com', password });
    const change = (newPassword: string) =>
      http()
        .post('/auth/password/change')
        .auth(collaborator, bearer)
        .send({ currentPassword: password, newPassword });
    await create('abcdef').expect(400);
    await create('abc123').expect(201);
    await change('123456').expect(400);
    await change('đường1').expect(204);
    await login('owner@example.com', 'đường1');
  });

  it('consumes password reset codes once, revokes sessions and deletes a user and their agents', async () => {
    const bearer = { type: 'bearer' } as const;
    const agent = await provision();
    await register(agent).expect(200);
    await http()
      .patch('/users/me')
      .auth(collaborator, bearer)
      .send({ displayName: 'Edge operator' })
      .expect(200);
    await http()
      .post('/auth/password/forgot')
      .send({ email: 'owner@example.com' })
      .expect(202);
    const mail = sendMail.mock.calls[0][0] as { text: string; html: string };
    const code = /Verification code: ([0-9]{6})/.exec(mail.text)?.[1];
    expect(code).toBeDefined();
    expect(mail.html).toContain(code);
    expect(mail.text).toContain('15 minutes');
    const reset = {
      email: ' Owner@Example.com ',
      code,
      newPassword: 'new456',
    };
    await http()
      .post('/auth/password/reset')
      .send({ ...reset, newPassword: 'onlyletters' })
      .expect(400);
    await http().post('/auth/password/reset').send(reset).expect(204);
    await http().post('/auth/password/reset').send(reset).expect(401);
    await http().get('/users/me').auth(collaborator, bearer).expect(401);
    const { body } = await http()
      .post('/auth/login')
      .send({ email: 'owner@example.com', password: reset.newPassword })
      .expect(200);
    await http()
      .delete('/users/me')
      .auth(body.access_token as string, bearer)
      .expect(204);
    expect(await users.exists({ _id: ownerId })).toBeNull();
    expect(await agents.exists({ _id: agent.agentId })).toBeNull();
    expect(await nodes.countDocuments()).toBe(0);
  });

  it('keeps the reset attempt budget and expiry across resends', async () => {
    const email = 'owner@example.com';
    const requestCode = () =>
      http().post('/auth/password/forgot').send({ email }).expect(202);
    const submitCode = (code: string) =>
      http()
        .post('/auth/password/reset')
        .send({ email, code, newPassword: 'reset1' });
    const readChallenge = () =>
      users
        .findById(ownerId)
        .select('+passwordResetAttempts +passwordResetExpiresAt')
        .orFail();
    const allowResend = () =>
      users.updateOne(
        { _id: ownerId },
        { $set: { passwordResetRetryAt: new Date(0) } },
      );

    await requestCode();
    await requestCode();
    expect(sendMail).toHaveBeenCalledTimes(1);
    const firstMail = sendMail.mock.calls[0][0] as { text: string };
    const original = await readChallenge();
    await submitCode(
      firstMail.text.includes('Verification code: 000000')
        ? '000001'
        : '000000',
    ).expect(401);
    await allowResend();
    await requestCode();
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(await readChallenge()).toMatchObject({
      passwordResetAttempts: 4,
      passwordResetExpiresAt: original.passwordResetExpiresAt,
    });
    const mail = sendMail.mock.calls[1][0] as { text: string };
    const code = /Verification code: ([0-9]{6})/.exec(mail.text)?.[1];
    expect(code).toBeDefined();
    const incorrectCode = code === '000000' ? '000001' : '000000';
    await Promise.all(
      Array.from({ length: 4 }, () => submitCode(incorrectCode).expect(401)),
    );
    expect((await readChallenge()).passwordResetAttempts).toBe(0);
    await allowResend();
    await requestCode();
    expect(sendMail).toHaveBeenCalledTimes(2);
    await submitCode(code!).expect(401);
  });

  it('starts Plus checkout without approval, replaces missing links and settles payment once', async () => {
    config.payos = {
      clientId: 'test-client-id',
      apiKey: 'test-api-key',
      checksumKey: 'test-checksum',
      returnUrl: 'https://example.test/success',
      cancelUrl: 'https://example.test/cancel',
    };
    const bearer = { type: 'bearer' } as const;
    const { body } = await googleCallback('google-new-code').expect(200);
    const token = body.access_token as string;
    await http()
      .get('/users/subscription-plans')
      .auth(token, bearer)
      .expect(200)
      .expect(({ body }) =>
        expect(body.plans).toContainEqual({
          plan: 'PLUS',
          maxAgentsAllowed: 10,
          requiresApproval: false,
          payment: {
            provider: 'payOS',
            amount: 2000,
            currency: 'VND',
            recurring: false,
          },
        }),
      );
    const requested = await http()
      .post('/users/me/subscriptions')
      .auth(token, bearer)
      .send({ plan: 'PLUS' })
      .expect(202);
    expect(requested.body).toMatchObject({
      status: 'AWAITING_PAYMENT',
      maxAgentsAllowed: 1,
    });
    const subscriptionId = requested.body.subscriptionId as string;
    const path = `/users/me/subscriptions/${subscriptionId}`;
    const sync = () =>
      http()
        .post(path + '/payment/sync')
        .auth(token, bearer);
    await sync().expect(409);
    await http()
      .post(`/users/subscription-requests/${subscriptionId}/approve`)
      .auth(admin, bearer)
      .expect(404);

    let orderCode: number | undefined;
    let paid = false;
    let lookupByLinkIdOnly = false;
    let amount = 2000;
    let failCreation = true;
    const attemptedCodes: number[] = [];
    const creationStarted = Promise.withResolvers<void>();
    const allowCreation = Promise.withResolvers<void>();
    const linkId = (code: number) => code.toString(16).padStart(32, '0');
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (typeof init.body !== 'string')
          throw new Error('Expected a JSON checkout request.');
        const submitted = JSON.parse(init.body) as {
          orderCode: number;
          amount: number;
          signature: string;
        };
        attemptedCodes.push(submitted.orderCode);
        expect(submitted.amount).toBe(2000);
        expect(submitted.signature).toMatch(/^[a-f\d]{64}$/);
        if (failCreation) {
          failCreation = false;
          return new Response(null, { status: 502 });
        }
        creationStarted.resolve();
        await allowCreation.promise;
        orderCode = submitted.orderCode;
        return Response.json({
          code: '00',
          data: {
            paymentLinkId: linkId(orderCode),
            orderCode,
            amount: 2000,
            currency: 'VND',
          },
        });
      }
      const lookupId = orderCode &&
        (lookupByLinkIdOnly ? linkId(orderCode) : orderCode.toString());
      if (!lookupId || !input.endsWith('/' + lookupId)) {
        return Response.json({ code: '101', data: null }, { status: 400 });
      }
      return Response.json({
        code: '00',
        data: {
          id: linkId(orderCode),
          orderCode,
          amount,
          amountPaid: paid ? amount : 0,
          amountRemaining: paid ? 0 : amount,
          status: paid ? 'PAID' : 'PENDING',
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const checkout = (key?: string) => {
      const operation = http()
        .post(path + '/checkout')
        .auth(token, bearer);
      return key ? operation.set('Idempotency-Key', key) : operation;
    };
    await checkout().expect(502);
    const inFlight = checkout('repeatable')
      .expect(200)
      .then((reply) => reply);
    try {
      await Promise.race([creationStarted.promise, inFlight]);
      for (const key of [undefined, 'repeatable', 'parallel']) {
        await checkout(key)
          .expect(409)
          .expect(({ body }) => {
            expect(body.message).toBe('Checkout is already in progress');
          });
      }
    } finally {
      allowCreation.resolve();
      await inFlight;
    }
    const original = (await inFlight).body;
    expect(attemptedCodes).toEqual([original.orderCode, original.orderCode]);
    expect(original).toMatchObject({
      orderCode,
      amount: 2000,
      checkoutUrl: `https://pay.payos.vn/web/${linkId(orderCode!)}`,
    });
    const current = await http()
      .get('/users/me/subscriptions/current')
      .auth(token, bearer)
      .expect(200);
    expect(current.body).toMatchObject({
      active: { plan: SubscriptionPlan.FREE, maxAgentsAllowed: 1 },
      pending: {
        subscriptionId,
        status: 'AWAITING_PAYMENT',
        paymentOrderCode: orderCode,
      },
    });
    for (const key of ['repeatable', 'another-key']) {
      expect((await checkout(key).expect(200)).body).toEqual(original);
    }
    expect(attemptedCodes).toHaveLength(2);
    lookupByLinkIdOnly = true;
    expect((await checkout('repeatable').expect(200)).body).toEqual(original);
    expect(attemptedCodes).toHaveLength(2);

    // The previously returned URL can disappear at payOS, even for the same idempotency key.
    orderCode = undefined;
    const recovered = (await checkout('repeatable').expect(200)).body;
    expect(recovered.orderCode).not.toBe(original.orderCode);
    expect(recovered.checkoutUrl).not.toBe(original.checkoutUrl);
    expect(attemptedCodes).toEqual([
      original.orderCode,
      original.orderCode,
      recovered.orderCode,
    ]);

    await provision(token);
    await http()
      .post('/agents')
      .auth(token, bearer)
      .send({ paths: [firstPath] })
      .expect(403);

    const webhook = (amount: number, invalidSignature = false) => {
      const paymentLinkId = linkId(orderCode!);
      const data = {
        amount,
        code: '00',
        currency: 'VND',
        orderCode,
        paymentLinkId,
      };
      const signature = createHmac('sha256', config.payos!.checksumKey)
        .update(
          `amount=${amount}&code=00&currency=VND&orderCode=${orderCode}&paymentLinkId=${paymentLinkId}`,
        )
        .digest('hex');
      return http()
        .post('/payments/payos/webhook')
        .send({
          data,
          signature: invalidSignature ? '0'.repeat(64) : signature,
        });
    };
    await webhook(2000, true).expect(401);
    await webhook(1000).expect(400);
    await webhook(2000).expect(503);
    paid = true;
    amount = 1000;
    await sync().expect(502);
    await webhook(2000).expect(502);
    amount = 2000;
    await sync()
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({ status: 'ACTIVE', paymentStatus: 'PAID' }),
      );
    await webhook(2000).expect(200);
    await webhook(2000).expect(200);
    await checkout('repeatable').expect(409);
    await provision(token);
    const audit = app.get<Model<AuditLogEntity>>(
      getModelToken(AuditLogEntity.name),
    );
    expect(
      await audit.countDocuments({ action: 'SUBSCRIPTION_PAYMENT_CONFIRMED' }),
    ).toBe(1);
  });

  it('normalizes login email and validates the simple HTTP DTOs', async () => {
    await login('  OWNER@EXAMPLE.COM  ');
    await http()
      .post('/auth/login')
      .send({ email: 'owner@example.com', password: 123 })
      .expect(400);
    await http()
      .post('/auth/login')
      .send({ email: 'owner@example.com', password, role: 'ADMIN' })
      .expect(400);
    await http()
      .get('/auth/google/callback')
      .query({ code: 'test', state: 'short' })
      .expect(400);
    await http()
      .get('/users/free-tier-requests')
      .auth(admin, { type: 'bearer' })
      .query({ after: 'invalid' })
      .expect(400);
    await http()
      .get('/users/free-tier-requests')
      .auth(admin, { type: 'bearer' })
      .query({ after: ownerId, extra: 'unexpected' })
      .expect(400);
    await http()
      .get('/users/free-tier-requests')
      .auth(admin, { type: 'bearer' })
      .query({ after: ownerId })
      .expect(200);
    await http()
      .put('/users/invalid/status')
      .auth(admin, { type: 'bearer' })
      .send({ status: 'ACTIVE' })
      .expect(400);
    await http()
      .put(`/users/${ownerId}/status`)
      .auth(admin, { type: 'bearer' })
      .send({ status: 'UNKNOWN' })
      .expect(400);
  });

  it('serializes quota checks and stores only a SHA-256 digest of each agent key', async () => {
    await users.updateOne({ _id: ownerId }, { maxAgentsAllowed: 1 });
    const responses = await Promise.all([
      http()
        .post('/agents')
        .auth(collaborator, { type: 'bearer' })
        .send({ paths: [firstPath] }),
      http()
        .post('/agents')
        .auth(collaborator, { type: 'bearer' })
        .send({ paths: [firstPath] }),
    ]);
    expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual(
      [201, 403],
    );
    const credentials = responses.find(({ status }) => status === 201)!
      .body as Provisioned;
    const { agentId, apiKey } = credentials;
    expect(credentials).toEqual({
      agentId: expect.any(String),
      apiKey: expect.any(String),
      managedNodes: [expect.any(String)],
    });
    const stored = await agents
      .findById(agentId)
      .select('+apiKeyHash')
      .lean()
      .orFail();
    expect(stored).toMatchObject({
      ownerId,
      status: AgentStatus.ONLINE,
      managedNodes: credentials.managedNodes,
    });
    expect(stored.apiKeyHash).toBe(
      'sha256:' + createHash('sha256').update(apiKey).digest('hex'),
    );
    await http()
      .post('/agents')
      .auth(admin, { type: 'bearer' })
      .send({ paths: [firstPath] })
      .expect(403);
    await http().post('/agents').expect(401);
  });

  it('rotates refresh tokens once and invalidates tokens and agents when a user is suspended', async () => {
    const agent = await provision();
    const loginResponse = await login('owner@example.com');
    const initial = refreshCookie(loginResponse.headers);
    expect(initial).toContain('HttpOnly');
    expect(initial).toContain('SameSite=Strict');
    expect(loginResponse.body).toEqual({ access_token: expect.any(String) });

    const refresh = (cookie: string) =>
      http()
        .post('/auth/refresh')
        .set('Cookie', cookie.split(';')[0])
        .set('x-bktraffic-csrf', '1');
    const rotated = await refresh(initial).expect(200);
    await refresh(initial).expect(401);
    const logout = await login('owner@example.com');
    const logoutCookie = refreshCookie(logout.headers);
    await http()
      .post('/auth/logout')
      .set('Cookie', logoutCookie.split(';')[0])
      .set('x-bktraffic-csrf', '1')
      .expect(204);
    await refresh(logoutCookie).expect(401);

    const updateStatus = (status: string, token: string) =>
      http()
        .put(`/users/${ownerId}/status`)
        .auth(token, { type: 'bearer' })
        .send({ status });
    await updateStatus('SUSPENDED', collaborator).expect(403);
    await updateStatus('SUSPENDED', admin).expect(200);
    expect(await agents.findById(agent.agentId)).toMatchObject({
      status: AgentStatus.REVOKED,
    });
    await register(agent).expect(401);
    await updateStatus('ACTIVE', admin).expect(200);
    await refresh(refreshCookie(rotated.headers)).expect(401);
    await http()
      .post('/agents')
      .auth(collaborator, { type: 'bearer' })
      .expect(401);
    await register(agent).expect(401);
    const logs = app.get<Model<AuditLogEntity>>(
      getModelToken(AuditLogEntity.name),
    );
    expect(
      await logs
        .findOne({ action: 'AGENTS_REVOKED', targetId: ownerId })
        .lean(),
    ).toMatchObject({ metadata: { revokedCount: 1 } });
  });

  it('revokes access and refresh for the logged-out session after cookie rotation', async () => {
    const loginResponse = await login('owner@example.com');
    const originalCookie = refreshCookie(loginResponse.headers).split(';')[0];
    const refreshed = await http()
      .post('/auth/refresh')
      .set('Cookie', originalCookie)
      .set('x-bktraffic-csrf', '1')
      .expect(200);
    expect(refreshCookie(refreshed.headers)).toBeDefined();

    await http()
      .post('/auth/logout')
      .set('Cookie', originalCookie)
      .set('x-bktraffic-csrf', '1')
      .expect(204);
    await http()
      .post('/agents')
      .auth(refreshed.body.access_token as string, { type: 'bearer' })
      .expect(401);
  });

  it('accepts an existing opaque refresh cookie and revokes its upgraded session on logout', async () => {
    const originalToken = randomBytes(32).toString('base64url');
    const sessions = app.get<Model<RefreshSessionEntity>>(
      getModelToken(RefreshSessionEntity.name),
    );
    await sessions.create({
      _id: randomUUID(),
      userId: ownerId,
      authVersion: 0,
      tokenDigest: createHash('sha256').update(originalToken).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const cookie = `refresh_token=${originalToken}`;
    const refreshed = await http()
      .post('/auth/refresh')
      .set('Cookie', cookie)
      .set('x-bktraffic-csrf', '1')
      .expect(200);
    await http()
      .post('/auth/logout')
      .set('Cookie', cookie)
      .set('x-bktraffic-csrf', '1')
      .expect(204);
    await http()
      .post('/agents')
      .auth(refreshed.body.access_token as string, { type: 'bearer' })
      .expect(401);
  });

  function googleCallback(code: string) {
    return http()
      .get('/auth/google/callback')
      .set('Cookie', 'google_oauth_flow=test-flow')
      .query({
        code,
        state: 'a'.repeat(43),
        scope: 'openid email',
        authuser: '0',
      });
  }

  it('returns browser Google logins to the same-origin map without a URL token', async () => {
    const oauthConfig = parseApplicationConfig({
      GOOGLE_CLIENT_ID: 'test-client',
      GOOGLE_CLIENT_SECRET: 'test-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:3000/auth/google/callback',
    });
    const oauth = new GoogleOAuthService(
      oauthConfig,
      new JwtService({ secret: oauthConfig.auth.jwtSecret }),
    );
    const { url, flow } = await oauth.begin();
    const params = new URL(url).searchParams;
    const client: {
      getToken(options: GetTokenOptions): Promise<{ tokens: Credentials }>;
    } = OAuth2Client.prototype;
    const exchange = vi.spyOn(client, 'getToken').mockResolvedValue({
      tokens: { id_token: 'google-id-token' },
    });
    const verifier: {
      verifyIdToken(options: VerifyIdTokenOptions): Promise<LoginTicket>;
    } = OAuth2Client.prototype;
    const verify = vi
      .spyOn(verifier, 'verifyIdToken')
      .mockResolvedValue(
        new LoginTicket('header', {
          sub: '555555555',
          iss: 'https://accounts.google.com',
          aud: 'test-client',
          nonce: params.get('nonce')!,
          email: 'new-google@example.com',
          email_verified: true,
          iat: 0,
          exp: 0,
        }),
      );
    const complete = vi
      .spyOn(app.get(GoogleOAuthService), 'complete')
      .mockImplementationOnce((...args) => oauth.complete(...args));
    try {
      const callback = await http()
        .get('/auth/google/callback')
        .query({ code: 'google-new-code', state: params.get('state')! })
        .set('Cookie', `google_oauth_flow=${flow}; google_oauth_flow_console=1`)
        .expect(303)
        .expect('Location', '/');
      expect(exchange).toHaveBeenCalledExactlyOnceWith({
        code: 'google-new-code',
        codeVerifier: expect.any(String),
      });
      const refresh = await http()
        .post('/auth/refresh')
        .set('Cookie', refreshCookie(callback.headers))
        .set('x-bktraffic-csrf', '1')
        .expect(200);
      await http()
        .get('/users/me')
        .auth(refresh.body.access_token as string, { type: 'bearer' })
        .expect(200);
    } finally {
      complete.mockRestore();
      exchange.mockRestore();
      verify.mockRestore();
    }
  });

  it('provisions Free once and sends one welcome email on concurrent Google callbacks', async () => {
    const [callback] = await Promise.all([
      googleCallback('google-new-code').expect(200),
      googleCallback('google-new-code').expect(200),
    ]);
    expect(refreshCookie(callback.headers)).toContain('HttpOnly');
    const user = await users
      .findOne({ email: 'new-google@example.com' })
      .select('+googleSubject')
      .lean()
      .orFail();
    expect(user).toMatchObject({
      googleSubject: '555555555',
      role: UserRole.USER,
      status: 'ACTIVE',
      maxAgentsAllowed: 1,
    });
    expect(await users.countDocuments({ email: user.email })).toBe(1);
    const token = callback.body.access_token as string;
    const current = await http()
      .get('/users/me/subscriptions/current')
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(current.body.active).toMatchObject({
      plan: 'FREE',
      status: 'ACTIVE',
      maxAgentsAllowed: 1,
    });
    const enrollment = await http()
      .post('/users/me/enroll-free-tier')
      .auth(token, { type: 'bearer' })
      .expect(202);
    expect(enrollment.body).toMatchObject({
      status: 'ACTIVE',
      subscriptionId: current.body.active.subscriptionId,
    });
    expect(sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: user.email, subject: 'Welcome to BKTraffic' }),
    );
  });

  it('rejects an email collision with an existing password account', async () => {
    await googleCallback('google-collision-code').expect(409);
    expect(await users.exists({ googleSubject: '987654321' })).toBeNull();
    await login('owner@example.com');
  });

  it('queues one Free Tier request and activates quota only after a single admin approval', async () => {
    const legacyEmail = 'legacy-free@example.com';
    await users.create({
      _id: randomUUID(),
      email: legacyEmail,
      role: UserRole.USER,
      passwordHash: await hash(password),
    });
    const token = (await login(legacyEmail)).body.access_token as string;
    const enroll = () =>
      http().post('/users/me/enroll-free-tier').auth(token, { type: 'bearer' });
    await http().post('/users/me/enroll-free-tier').expect(401);
    await http()
      .get('/users/free-tier-requests')
      .auth(token, { type: 'bearer' })
      .expect(403);
    let finishDelivery!: () => void;
    const pendingDelivery = new Promise<void>((resolve) => {
      finishDelivery = resolve;
    });
    sendMail.mockReturnValue(pendingDelivery);

    try {
      const responses = await Promise.all([enroll(), enroll()]);
      expect(
        responses.map(({ status }) => status).sort((a, b) => a - b),
      ).toEqual([202, 409]);
      expect(
        responses.find(({ status }) => status === 202)?.body,
      ).toMatchObject({
        status: 'PENDING',
        maxAgentsAllowed: 0,
      });
      await vi.waitFor(() =>
        expect(sendMail).toHaveBeenCalledExactlyOnceWith({
          to: 'admin@example.com',
          subject: 'BKTraffic Control Plane - Free Tier Approval Requested',
          text: expect.stringContaining(legacyEmail),
          html: expect.stringContaining('A subscription request needs review'),
        }),
      );
      await http()
        .post('/agents')
        .auth(token, { type: 'bearer' })
        .send({ paths: [firstPath] })
        .expect(403);

      const user = await users
        .findOne({ email: legacyEmail })
        .lean()
        .orFail();
      const adminUser = await users
        .findOne({ role: UserRole.ADMIN })
        .lean()
        .orFail();
      const listRequests = () =>
        http().get('/users/free-tier-requests').auth(admin, { type: 'bearer' });
      expect((await listRequests().expect(200)).body).toEqual({
        requests: [
          {
            userId: user._id,
            email: user.email,
            requestedAt: expect.any(String),
          },
        ],
        nextCursor: null,
      });

      const approve = (accessToken: string) =>
        http()
          .post(`/users/${user._id}/approve-free-tier`)
          .auth(accessToken, { type: 'bearer' });
      await approve(token).expect(403);
      const approvals = await Promise.all([approve(admin), approve(admin)]);
      expect(
        approvals.map(({ status }) => status).sort((a, b) => a - b),
      ).toEqual([200, 404]);
      expect(
        approvals.find(({ status }) => status === 200)?.body,
      ).toMatchObject({
        userId: user._id,
        maxAgentsAllowed: 1,
      });
      await vi.waitFor(() =>
        expect(sendMail).toHaveBeenNthCalledWith(2, {
          to: user.email,
          subject: 'Welcome to BKTraffic Control Plane - Free Tier Activated',
          text: expect.stringContaining('Edge agent quota: 1'),
          html: expect.stringContaining('Your Free Tier plan is active'),
        }),
      );
      expect(sendMail).toHaveBeenCalledTimes(2);
      expect((await listRequests().expect(200)).body).toEqual({
        requests: [],
        nextCursor: null,
      });
      expect((await enroll().expect(202)).body).toMatchObject({
        status: 'ACTIVE',
      });
      const logs = app.get<Model<AuditLogEntity>>(
        getModelToken(AuditLogEntity.name),
      );
      expect(
        await logs.countDocuments({
          actorId: user._id,
          targetId: user._id,
          action: 'FREE_TIER_REQUESTED',
        }),
      ).toBe(1);
      expect(
        await logs.countDocuments({
          actorId: adminUser._id,
          targetId: user._id,
          action: 'FREE_TIER_ENROLLED',
        }),
      ).toBe(1);
      await provision(token);
      await http()
        .post('/agents')
        .auth(token, { type: 'bearer' })
        .send({ paths: [firstPath] })
        .expect(403);
    } finally {
      finishDelivery();
    }
  });

  it('upgrades Free to Plus without stacking, then cancels the active package', async () => {
    // Exercise all ten quota slots without reaching the independent request rate limit.
    const increment = rateLimiter.increment.bind(rateLimiter);
    vi.spyOn(rateLimiter, 'increment').mockImplementation(
      (key, ttl, limit, blockDuration, name) =>
        increment(key, ttl, Math.max(limit, 20), blockDuration, name),
    );
    config.payos = {
      clientId: 'test-client-id',
      apiKey: 'test-api-key',
      checksumKey: 'test-checksum',
      returnUrl: 'https://example.test/success',
      cancelUrl: 'https://example.test/cancel',
    };
    const paymentLinkId = '1'.repeat(32);
    let orderCode: number;
    let paid = false;
    let cancelled = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.endsWith('/cancel')) cancelled = true;
        if (init?.method === 'POST' && !cancelled) {
          orderCode = (JSON.parse(init.body as string) as { orderCode: number })
            .orderCode;
          return Response.json({
            code: '00',
            data: { orderCode, amount: 2000, currency: 'VND', paymentLinkId },
          });
        }
        return Response.json({
          code: '00',
          data: {
            id: paymentLinkId,
            orderCode,
            amount: 2000,
            amountPaid: paid ? 2000 : 0,
            amountRemaining: paid ? 0 : 2000,
            status: cancelled ? 'CANCELLED' : paid ? 'PAID' : 'PENDING',
          },
        });
      }),
    );
    const callback = await googleCallback('google-new-code').expect(200);
    const token = callback.body.access_token as string;
    const bearer = { type: 'bearer' } as const;
    const requestPlan = (plan: string) =>
      http().post('/users/me/subscriptions').auth(token, bearer).send({ plan });
    const approve = (id: string) =>
      http()
        .post(`/users/subscription-requests/${id}/approve`)
        .auth(admin, bearer);
    const cancel = (id: string, as = token) =>
      http().delete(`/users/me/subscriptions/${id}`).auth(as, bearer);
    await requestPlan('UNKNOWN').expect(400);

    const free = await requestPlan('FREE').expect(202);
    expect(free.body.status).toBe('ACTIVE');
    const freeId = free.body.subscriptionId as string;
    const firstAgent = await provision(token);

    const withdrawn = await requestPlan('PLUS').expect(202);
    const withdrawnId = withdrawn.body.subscriptionId as string;
    await http()
      .post(`/users/me/subscriptions/${withdrawnId}/checkout`)
      .auth(token, bearer)
      .expect(200);
    await cancel(withdrawnId)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'CANCELLED',
          maxAgentsAllowed: 1,
        });
      });
    expect(cancelled).toBe(true);
    cancelled = false;
    await approve(withdrawnId).expect(404);
    await http()
      .get('/users/me/subscriptions/current')
      .auth(token, bearer)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          active: { subscriptionId: freeId },
          pending: null,
        });
      });

    const plus = await requestPlan('PLUS').expect(202);
    const plusId = plus.body.subscriptionId as string;
    expect(plus.body).toMatchObject({
      plan: 'PLUS',
      status: 'AWAITING_PAYMENT',
      maxAgentsAllowed: 1,
    });
    await http()
      .post('/agents')
      .auth(token, bearer)
      .send({ paths: [firstPath] })
      .expect(403);
    await approve(plusId).expect(404);
    await http()
      .post(`/users/me/subscriptions/${plusId}/checkout`)
      .auth(token, bearer)
      .expect(200);
    paid = true;
    await http()
      .post(`/users/me/subscriptions/${plusId}/payment/sync`)
      .auth(token, bearer)
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({ status: 'ACTIVE', paymentStatus: 'PAID' }),
      );

    const subscriptions = app.get<Model<SubscriptionEntity>>(
      getModelToken(SubscriptionEntity.name),
    );
    expect(await subscriptions.findById(freeId).lean()).toMatchObject({
      status: 'SUPERSEDED',
    });
    expect(await subscriptions.findById(plusId).lean()).toMatchObject({
      expiresAt: null,
      status: 'ACTIVE',
    });
    const newer = await provision(token);
    for (let active = 2; active < 10; active++) await provision(token);
    await http()
      .post('/agents')
      .auth(token, bearer)
      .send({ paths: [firstPath] })
      .expect(403);

    await cancel(plusId, collaborator).expect(404);
    const flServer = await registerFlServer('Quota test');
    const servers = app.get<Model<FlServerEntity>>(
      getModelToken(FlServerEntity.name),
    );
    await servers.updateOne(
      { _id: flServer.serverId },
      {
        $set: {
          training_enabled: true,
          admissionMode: 'MANUAL',
          accessPolicy: 'WHITELIST',
          grantedAgentIds: [firstAgent.agentId, newer.agentId],
          whitelistedAgentIds: [firstAgent.agentId, newer.agentId],
        },
      },
    );
    await agents.updateOne(
      { _id: newer.agentId },
      { $set: { flTrainingAllowed: true } },
    );
    vi.spyOn(app.get(AuditService), 'append').mockRejectedValueOnce(
      new Error('subscription cancellation audit failure'),
    );
    await cancel(plusId).expect(500);
    expect(await subscriptions.findById(plusId).lean()).toMatchObject({
      status: 'ACTIVE',
    });
    expect(await agents.findById(newer.agentId).lean()).toMatchObject({
      flMode: 'PUBLIC',
    });
    await cancel(plusId)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'CANCELLED',
          maxAgentsAllowed: 1,
          active: { plan: 'FREE', status: 'ACTIVE', maxAgentsAllowed: 1 },
        });
      });
    await cancel(plusId).expect(200);
    expect(await agents.findById(firstAgent.agentId).lean()).toMatchObject({
      flMode: 'PUBLIC',
    });
    expect(
      await agents
        .findById(newer.agentId)
        .select('flMode privateByPlanQuota flTrainingAllowed')
        .lean(),
    ).toMatchObject({
      flMode: 'PRIVATE',
      flTrainingAllowed: false,
      privateByPlanQuota: true,
    });
    expect(await servers.findById(flServer.serverId).lean()).toMatchObject({
      grantedAgentIds: [firstAgent.agentId],
      whitelistedAgentIds: [firstAgent.agentId],
    });
    await http()
      .post(`/internal/fl/servers/${flServer.serverId}/agents/verify`)
      .auth(flServer.apiKey, bearer)
      .send({ apiKey: newer.apiKey })
      .expect(403)
      .expect(({ body }) => {
        expect(body.code).toBe('AGENT_PRIVATE_MODE');
      });
    await http()
      .get('/api/agents/me/topology')
      .set('x-api-key', newer.apiKey)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ flMode: 'PRIVATE', fl_servers: [] });
      });
    await http()
      .post('/nodes/observations')
      .set('x-api-key', newer.apiKey)
      .send({
        observations: [
          {
            nodeId: newer.managedNodes[0],
            observedSpeed: 20,
            bucketStart: '2026-01-01T00:00:00Z',
            validUntil: '2026-01-01T00:15:00Z',
          },
        ],
      })
      .expect(403);
    await http()
      .patch(`/agents/${newer.agentId}/config`)
      .auth(token, bearer)
      .send({ flMode: 'PUBLIC' })
      .expect(403)
      .expect(({ body }) => {
        expect(body.message).toBe(
          'Public agent quota exceeded for current plan',
        );
      });
    await http()
      .post('/agents')
      .auth(token, bearer)
      .send({ name: 'Local draft', flMode: 'PRIVATE' })
      .expect(201);
    await http()
      .get('/agents/stats')
      .auth(token, bearer)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          quotaUsed: 1,
          totalAgents: 11,
          maxAgentsAllowed: 1,
        });
      });
    await http()
      .post('/agents')
      .auth(token, bearer)
      .send({ paths: [firstPath] })
      .expect(403);
    await register(firstAgent).expect(200);
    const history = await http()
      .get('/users/me/subscriptions')
      .auth(token, bearer)
      .expect(200);
    expect(history.body.subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subscriptionId: freeId,
          status: 'SUPERSEDED',
        }),
        expect.objectContaining({
          subscriptionId: withdrawnId,
          status: 'CANCELLED',
        }),
        expect.objectContaining({
          subscriptionId: plusId,
          status: 'CANCELLED',
          endedAt: expect.any(String),
        }),
      ]),
    );
    const newFree = await requestPlan('FREE').expect(202);
    expect(newFree.body).toMatchObject({
      status: 'ACTIVE',
      maxAgentsAllowed: 1,
    });
    await cancel(newFree.body.subscriptionId as string).expect(409);

    await http()
      .patch(`/agents/${firstAgent.agentId}/config`)
      .auth(token, bearer)
      .send({ flMode: 'PRIVATE' })
      .expect(200);
    await http()
      .patch(`/agents/${newer.agentId}/config`)
      .auth(token, bearer)
      .send({ flMode: 'PUBLIC' })
      .expect(200);
    expect(await agents.findById(newer.agentId).lean()).not.toHaveProperty(
      'privateByPlanQuota',
    );
  });

  it('expires a paid plan and restores Free without ending the pending request', async () => {
    const subscriptions = app.get<Model<SubscriptionEntity>>(
      getModelToken(SubscriptionEntity.name),
    );
    const id = randomUUID();
    const pending = randomUUID();
    await users.updateOne({ _id: ownerId }, { $set: { maxAgentsAllowed: 10 } });
    await subscriptions.create([
      {
        _id: id,
        userId: ownerId,
        plan: 'PLUS',
        status: 'ACTIVE',
        maxAgentsAllowed: 10,
        expiresAt: new Date(0),
      },
      {
        _id: pending,
        userId: ownerId,
        plan: 'FREE',
        status: 'PENDING',
        maxAgentsAllowed: 1,
      },
    ]);
    const newer = await provision();
    const older = await provision();
    await storage.query(
      "UPDATE agents SET document = jsonb_set(document, '{createdAt}', $2::jsonb) WHERE id = $1",
      [older.agentId, json(new Date(0))],
    );
    await app.get(SubscriptionsService).expirePaidSubscriptions();
    expect(await subscriptions.findById(id).lean()).toMatchObject({
      status: 'EXPIRED',
    });
    expect(await subscriptions.findById(pending).lean()).toMatchObject({
      status: 'PENDING',
    });
    expect(
      await subscriptions.findOne({ userId: ownerId, status: 'ACTIVE' }).lean(),
    ).toMatchObject({ plan: 'FREE' });
    expect(await users.findById(ownerId).lean()).toMatchObject({
      maxAgentsAllowed: 1,
    });
    expect(await agents.findById(newer.agentId).lean()).toMatchObject({
      flMode: 'PRIVATE',
    });
    expect(await agents.findById(older.agentId).lean()).toMatchObject({
      flMode: 'PUBLIC',
    });
  });

  it('repairs quota-zero accounts and cancels all prior subscription history on migration', async () => {
    const subscriptions = app.get<Model<SubscriptionEntity>>(
      getModelToken(SubscriptionEntity.name),
    );
    const old = await provision();
    const excess = await provision();
    const unchanged = (await users.findOne({ role: 'ADMIN' }).orFail())._id;
    await users.updateOne(
      { _id: unchanged },
      { $set: { maxAgentsAllowed: 5 } },
    );
    await users.updateOne({ _id: ownerId }, { $set: { maxAgentsAllowed: 0 } });
    const history = [
      'REJECTED',
      'SUPERSEDED',
      'CANCELLED',
      'ACTIVE',
      'PENDING',
    ].map((status) => ({
      _id: randomUUID(),
      userId: ownerId,
      plan: 'PLUS',
      status,
      maxAgentsAllowed: 10,
    }));
    await subscriptions.create(history);
    await storage.query('DROP INDEX subscriptions_paid_expiry');
    await storage.query('DELETE FROM bktraffic_schema WHERE version = 3');
    await storage.initialize();
    await storage.initialize();
    expect(await users.findById(ownerId).lean()).toMatchObject({
      maxAgentsAllowed: 1,
    });
    expect(await users.findById(unchanged).lean()).toMatchObject({
      maxAgentsAllowed: 5,
    });
    expect(
      await subscriptions.countDocuments({
        userId: ownerId,
        status: 'CANCELLED',
      }),
    ).toBe(history.length);
    expect(
      await subscriptions.countDocuments({
        userId: ownerId,
        status: 'ACTIVE',
        plan: 'FREE',
      }),
    ).toBe(1);
    expect(await agents.findById(old.agentId).lean()).toMatchObject({
      flMode: 'PUBLIC',
    });
    expect(await agents.findById(excess.agentId).lean()).toMatchObject({
      flMode: 'PRIVATE',
      privateByPlanQuota: true,
    });
  });

  it('signs in a pre-linked Google account by its verified subject', async () => {
    const accountId = randomUUID();
    await users.create({
      _id: accountId,
      role: UserRole.USER,
      email: 'google@example.com',
      googleSubject: '123456789',
      maxAgentsAllowed: 5,
    });
    const callback = await googleCallback('google-test-code').expect(200);
    expect(refreshCookie(callback.headers)).toContain('HttpOnly');
    const token = callback.body.access_token as string;
    const profile = await http()
      .get('/users/me')
      .auth(token, { type: 'bearer' })
      .expect(200);
    expect(profile.body).toMatchObject({ userId: accountId, maxAgentsAllowed: 5 });
    expect(sendMail).not.toHaveBeenCalled();
    await provision(callback.body.access_token as string);
    expect(await agents.countDocuments({ ownerId: accountId })).toBe(1);
  });

  it('authenticates newly enrolled legacy agents without losing existing coverage', async () => {
    const adminUser = await users
      .findOne({ role: UserRole.ADMIN })
      .orFail()
      .lean();
    const agentId = randomUUID();
    const nodeId = randomUUID();
    const graph = app.get(RegistrationRepository);
    await graph.mutateGraph((session) =>
      graph.importLegacyRegistration(
        { _id: agentId, managedNodes: [nodeId] },
        [{ _id: nodeId, h3Cells: ['8c65b56a0a733ff'] }],
        session,
      ),
    );
    const service = app.get(AgentService);
    const enrolled = await service.enrollLegacyAgent(
      adminUser._id,
      ownerId,
      agentId,
    );
    await expect(
      service.enrollLegacyAgent(adminUser._id, ownerId, agentId),
    ).rejects.toMatchObject({ status: 404 });
    await http()
      .post(`/topology/nodes/${nodeId}/submissions`)
      .set('x-api-key', enrolled.apiKey)
      .send({ submissions: [prediction(nodeId)] })
      .expect(201);
    expect(await agents.findById(agentId).lean()).toMatchObject({
      ownerId,
      managedNodes: [nodeId],
    });
  });

  it('serializes competing registrations and rolls back on node-insert failure', async () => {
    const first = await provision();
    const second = await provision();
    const responses = await Promise.all([register(first), register(second)]);
    expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual(
      [200, 409],
    );
    expect(await nodes.countDocuments()).toBe(3);
    const winning = responses.find(({ status }) => status === 200)!
      .body as Registration;
    const existingNode = await nodes
      .findById(winning.managedNodes.at(-1))
      .orFail()
      .lean();
    const losingAgent = winning.agentId === first.agentId ? second : first;
    const graph = app.get(RegistrationRepository);
    await expect(
      graph.mutateGraph((session) =>
        graph.saveRegistration(
          losingAgent.agentId,
          {
            nodeIds: [existingNode._id],
            pathNodeIds: [existingNode._id],
            newNodes: [existingNode],
            extendedNodes: new Map(),
          },
          session,
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await agents.findById(losingAgent.agentId).lean()).toMatchObject({
      managedNodes: losingAgent.managedNodes,
      status: AgentStatus.ONLINE,
    });
  });

  it('extends shared node coverage through all registration routes and rolls back a failed extension', async () => {
    config.topology.resolution = 12;
    config.topology.overlapThreshold = 0.5;
    const first = await provision(collaborator, [firstPath]);
    const [nodeId] = first.managedNodes;
    const readNode = () => nodes.findById(nodeId).lean().orFail();
    const original = await readNode();
    const ownerExtension = [...firstPath, [10.7712, 106.6572]];
    const provisionExtension = [...ownerExtension, [10.77135, 106.65735]];
    const machineExtension = [...provisionExtension, [10.7715, 106.6575]];

    await http()
      .post(`/agents/${first.agentId}/routes`)
      .auth(collaborator, { type: 'bearer' })
      .send({ path: ownerExtension, freeFlowSpeed: 48 })
      .expect(200, { agentId: first.agentId, managedNodes: [nodeId] });
    expect((await readNode()).h3Cells).toHaveLength(
      original.h3Cells.length + 1,
    );
    expect(await readNode()).toMatchObject({ freeFlowSpeed: 48 });

    const other = await provision(collaborator, [provisionExtension]);
    expect(other.managedNodes).toEqual([nodeId]);
    const before = (await readNode()).h3Cells;
    expect(before).toHaveLength(original.h3Cells.length + 2);

    const audit = vi
      .spyOn(app.get(AuditService), 'append')
      .mockRejectedValueOnce(new Error('audit failed'));
    try {
      await register(first, [machineExtension]).expect(500);
      expect((await readNode()).h3Cells).toEqual(before);
    } finally {
      audit.mockRestore();
    }

    const responses = await Promise.all([
      register(first, [machineExtension]),
      register(other, [machineExtension]),
    ]);
    expect(responses.map(({ status }) => status).sort((a, b) => a - b)).toEqual(
      [200, 409],
    );
    const extended = await readNode();
    expect(await nodes.countDocuments()).toBe(1);
    expect(extended.h3Cells.slice(0, before.length)).toEqual(before);
    expect(extended.h3Cells).toHaveLength(before.length + 1);
    expect(new Set(extended.h3Cells).size).toBe(extended.h3Cells.length);
    expect(extended.coordinates).toEqual(original.coordinates);
  });

  it('retains previous coverage and keeps shared nodes until their last reference is removed', async () => {
    const registration = await provision(collaborator, [firstPath]);
    const other = await provision(collaborator, [firstPath, secondPath]);
    const first = registration;
    const second = other;
    expect(other.managedNodes[0]).toBe(registration.managedNodes[0]);

    const thirdPath = [
      [10.779, 106.661],
      [10.7791, 106.6611],
    ];
    const expanded = (await register(first, [thirdPath]).expect(200))
      .body as Registration;
    expect(expanded.managedNodes).toEqual([
      registration.managedNodes[0],
      expect.any(String),
    ]);
    const remove = (agentId: string) =>
      http()
        .delete(`/topology/agents/${agentId}`)
        .auth(collaborator, { type: 'bearer' });
    await remove(first.agentId).expect(204);
    expect(await nodes.countDocuments()).toBe(2);
    await remove(second.agentId).expect(204);
    expect(await nodes.countDocuments()).toBe(0);
  });

  it('validates JSON batches and rejects all rows when one node is outside the agent scope', async () => {
    const agent = await provision(collaborator, [firstPath, secondPath]);
    const other = await provision();
    const [firstNode, secondNode] = agent.managedNodes;
    const submissions = app.get<Model<NodeSubmissionEntity>>(
      getModelToken(NodeSubmissionEntity.name),
    );
    const submit = (key: string, rows: unknown[], url = '/nodes/submissions') =>
      http().post(url).set('x-api-key', key).send({ submissions: rows });

    await submit(other.apiKey, [prediction(firstNode)]).expect(403);
    await submit(agent.apiKey, [
      prediction(firstNode),
      prediction(randomUUID()),
    ]).expect(403);
    await submit(
      agent.apiKey,
      [prediction(firstNode)],
      '/nodes/invalid/submissions',
    ).expect(400);
    await submit(
      agent.apiKey,
      [prediction(firstNode)],
      `/nodes/${randomUUID()}/submissions`,
    ).expect(403);
    await submit(
      agent.apiKey,
      [prediction(secondNode)],
      `/nodes/${firstNode}/submissions`,
    ).expect(400);
    await submit(agent.apiKey, [
      { ...prediction(firstNode), confidence: 2 },
    ]).expect(400);
    await submit(agent.apiKey, [
      prediction(firstNode),
      { ...prediction(secondNode), timestamp: 'bad' },
    ]).expect(400);
    expect(await submissions.countDocuments()).toBe(0);

    const batch = await submit(agent.apiKey, [
      prediction(firstNode),
      prediction(secondNode),
    ]).expect(201);
    expect(batch.body).toEqual({
      submissionIds: [expect.any(String), expect.any(String)],
      duplicates: 0,
    });
    const stored = await submissions.find({ agentId: agent.agentId }).lean();
    expect(stored).toEqual(
      expect.arrayContaining(
        [firstNode, secondNode].map((nodeId) =>
          expect.objectContaining({
            agentId: agent.agentId,
            nodeId,
            speedRatio: 0.65,
            horizonMinutes: 10,
            rawTimestamp: new Date(timestamp),
            confidence: 0.89,
            timestamp: new Date(timestamp),
          }),
        ),
      ),
    );
    expect(stored).toHaveLength(2);
    await submit(
      agent.apiKey,
      [prediction(firstNode)],
      `/nodes/${firstNode}/submissions`,
    ).expect(201);
    await submit(agent.apiKey, [prediction(firstNode)]).expect(201);
    await register(agent).expect('X-RateLimit-Limit', '120').expect(409);
  });

  it('upgrades an existing Argon2 agent key on successful authentication and rejects it after revocation', async () => {
    const agent = await provision();
    await agents.updateOne(
      { _id: agent.agentId },
      { apiKeyHash: await hash(agent.apiKey) },
    );
    const {
      managedNodes: [nodeId],
    } = (await register(agent).expect(200)).body as Registration;
    const stored = await agents
      .findById(agent.agentId)
      .select('+apiKeyHash')
      .lean()
      .orFail();
    expect(stored.apiKeyHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    await http()
      .put(`/users/${ownerId}/status`)
      .auth(admin, { type: 'bearer' })
      .send({ status: 'SUSPENDED' })
      .expect(200);
    await http()
      .post('/nodes/submissions')
      .set('x-api-key', agent.apiKey)
      .send({ submissions: [prediction(nodeId)] })
      .expect(401);
    // A request that cleared the guard earlier must also fail at the write.
    await expect(
      app.get(SubmissionService).submit(agent.agentId, {
        submissions: [
          {
            ...prediction(nodeId),
            timestamp: new Date(timestamp),
            generatedAt: new Date(prediction(nodeId).generatedAt),
          },
        ],
      }),
    ).rejects.toMatchObject({ status: 403 });
    const submissions = app.get<Model<NodeSubmissionEntity>>(
      getModelToken(NodeSubmissionEntity.name),
    );
    expect(await submissions.countDocuments()).toBe(0);
  });

  it('preserves legacy node reads and hides agent details from other users', async () => {
    const agent = await provision(collaborator, [firstPath]);
    const [nodeId] = agent.managedNodes;
    const url = `/topology/agents/${agent.agentId}`;
    expect(
      (await http().get(url).auth(collaborator, { type: 'bearer' }).expect(200))
        .body.nodes,
    ).toEqual([
      {
        _id: nodeId,
        h3Cells: expect.any(Array),
        coordinates: firstPath,
        freeFlowVersion: 1,
      },
    ]);

    await nodes.updateOne({ _id: nodeId }, { $unset: { coordinates: 1 } });
    expect(
      (await http().get(url).auth(admin, { type: 'bearer' }).expect(200)).body
        .nodes,
    ).toEqual([
      { _id: nodeId, h3Cells: expect.any(Array), freeFlowVersion: 1 },
    ]);

    await users.create({
      _id: randomUUID(),
      email: 'other@example.com',
      passwordHash: await hash(password),
      role: UserRole.USER,
    });
    const outsider = (await login('other@example.com')).body
      .access_token as string;
    await http().get(url).auth(outsider, { type: 'bearer' }).expect(404);
    await http().delete(url).auth(outsider, { type: 'bearer' }).expect(404);
  });
});
