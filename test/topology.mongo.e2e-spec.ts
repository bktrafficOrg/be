import type { INestApplication } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { hash } from 'argon2';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Mongoose, type Connection, type Model } from 'mongoose';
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
import { AuditLogEntity } from '../src/control-plane/audit/entities/audit-log.entity.js';
import { RefreshSessionEntity } from '../src/control-plane/identity/entities/refresh-session.entity.js';
import { SubscriptionEntity } from '../src/control-plane/subscriptions/entities/subscription.entity.js';
import { NodeSubmissionEntity } from '../src/control-plane/submissions/entities/node-submission.entity.js';
import {
  UserEntity,
  UserRole,
} from '../src/control-plane/identity/entities/user.entity.js';
import { RedisRateLimitStorage } from '../src/control-plane/rate-limit/rate-limit.module.js';
import {
  AgentEntity,
  AgentStatus,
} from '../src/control-plane/agents/entities/agent.entity.js';
import { NodeEntity } from '../src/topology/entities/node.entity.js';
import { MongoRegistrationRepository } from '../src/topology/storage/mongo-registration.repository.js';
import { RedisCoverageCache } from '../src/topology/storage/redis-coverage.cache.js';

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail }) },
}));

const uri = process.env.BKTRAFFIC_TEST_MONGODB_URI;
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
  predictedSpeed: 45.5,
  confidence: 0.89,
  timestamp,
});

type Provisioned = { agentId: string; apiKey: string };
type Registration = { agentId: string; managedNodes: string[] };

function refreshCookie(headers: Record<string, unknown>) {
  const cookies = headers['set-cookie'] as string[];
  return cookies.find((cookie) => cookie.startsWith('refresh_token='))!;
}

describe.runIf(Boolean(uri))('Control plane with MongoDB transactions', () => {
  let connection: Connection;
  let app: INestApplication<App>;
  let users: Model<UserEntity>;
  let agents: Model<AgentEntity>;
  let nodes: Model<NodeEntity>;
  let ownerId: string;
  let admin: string;
  let collaborator: string;
  let rateLimiter: ThrottlerStorageService;
  let config: ReturnType<typeof parseApplicationConfig>;
  const http = () => request(app.getHttpServer());

  async function login(email: string) {
    return http().post('/auth/login').send({ email, password }).expect(200);
  }

  async function provision(as = collaborator) {
    const response = await http()
      .post('/agents')
      .auth(as, { type: 'bearer' })
      .expect(201);
    return response.body as Provisioned;
  }

  function register(agent: Provisioned, paths = [firstPath]) {
    return http()
      .post('/topology/register')
      .set('x-api-key', agent.apiKey)
      .send({ paths });
  }

  beforeEach(async () => {
    sendMail.mockReset();
    sendMail.mockResolvedValue(undefined);
    connection = await new Mongoose()
      .createConnection(uri!, { dbName: `bktraffic_test_${randomUUID()}` })
      .asPromise();
    rateLimiter = new ThrottlerStorageService();
    config = parseApplicationConfig({
      ...process.env,
      SMTP_URL: 'smtps://smtp.example.com:465',
      SMTP_FROM: 'welcome@example.com',
    });
    config.payos = undefined;
    const fixture = await Test.createTestingModule({ imports: [AppModule] })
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
      })
      .compile();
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
        role: UserRole.COLLABORATOR,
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
    await connection.dropDatabase();
    await app.close();
  });

  it('rotates the key, transfers a node and revokes submission access on removal', async () => {
    const original = await provision();
    const destination = await provision();
    const bearer = { type: 'bearer' } as const;
    const registered = (await register(original).expect(200))
      .body as Registration;
    const [nodeId] = registered.managedNodes;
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

  it('consumes password reset codes once, revokes sessions and deletes a collaborator and their agents', async () => {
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
    const mail = sendMail.mock.calls[0][0] as { text: string };
    const code = /[A-Za-z0-9_-]{43}/.exec(mail.text)?.[0];
    expect(code).toBeDefined();
    const reset = { code, newPassword: 'a different secure password' };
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

  it('requires verified payOS payment and settles a Plus request only once', async () => {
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
    const requested = await http()
      .post('/users/me/subscriptions')
      .auth(token, bearer)
      .send({ plan: 'PLUS' })
      .expect(202);
    const subscriptionId = requested.body.subscriptionId as string;
    const path = `/users/me/subscriptions/${subscriptionId}`;
    await http()
      .post(path + '/checkout')
      .auth(token, bearer)
      .expect(409);
    await http()
      .post(`/users/subscription-requests/${subscriptionId}/approve`)
      .auth(admin, bearer)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'PENDING',
          paymentRequired: true,
          amount: 1000,
        });
      });

    let orderCode: number | undefined;
    let paid = false;
    const paymentLinkId = '1'.repeat(32);
    const fetchMock = vi.fn((_input: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (typeof init.body !== 'string')
          throw new Error('Expected a JSON checkout request.');
        const submitted = JSON.parse(init.body) as {
          orderCode: number;
          amount: number;
          signature: string;
        };
        orderCode = submitted.orderCode;
        expect(submitted.amount).toBe(1000);
        expect(submitted.signature).toMatch(/^[a-f\d]{64}$/);
        return Response.json({
          code: '00',
          data: { paymentLinkId, orderCode, amount: 1000, currency: 'VND' },
        });
      }
      if (!orderCode) return Response.json({ code: '231', data: null });
      return Response.json({
        code: '00',
        data: {
          id: paymentLinkId,
          orderCode,
          amount: 1000,
          amountPaid: paid ? 1000 : 0,
          amountRemaining: paid ? 0 : 1000,
          status: paid ? 'PAID' : 'PENDING',
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const checkout = () =>
      http()
        .post(path + '/checkout')
        .auth(token, bearer)
        .expect(200);
    expect((await checkout()).body).toMatchObject({
      orderCode,
      amount: 1000,
      checkoutUrl: `https://pay.payos.vn/web/${paymentLinkId}`,
    });
    await checkout();
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
    ).toHaveLength(1);
    await http().delete(path).auth(token, bearer).expect(409);
    await http().post('/agents').auth(token, bearer).expect(403);

    const data = {
      amount: 1000,
      code: '00',
      currency: 'VND',
      orderCode,
      paymentLinkId,
    };
    const signature = createHmac('sha256', config.payos.checksumKey)
      .update(
        `amount=1000&code=00&currency=VND&orderCode=${orderCode}&paymentLinkId=${paymentLinkId}`,
      )
      .digest('hex');
    const webhook = (signature: string) =>
      http().post('/payments/payos/webhook').send({ data, signature });
    await webhook('0'.repeat(64)).expect(401);
    await webhook(signature).expect(503);
    paid = true;
    await webhook(signature).expect(200);
    await webhook(signature).expect(200);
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
      http().post('/agents').auth(collaborator, { type: 'bearer' }),
      http().post('/agents').auth(collaborator, { type: 'bearer' }),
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
    });
    const stored = await agents
      .findById(agentId)
      .select('+apiKeyHash')
      .orFail();
    expect(stored).toMatchObject({
      ownerId,
      status: AgentStatus.OFFLINE,
      managedNodes: [],
    });
    expect(stored.apiKeyHash).toBe(
      'sha256:' + createHash('sha256').update(apiKey).digest('hex'),
    );
    await http().post('/agents').auth(admin, { type: 'bearer' }).expect(403);
    await http().post('/agents').expect(401);
  });

  it('rotates refresh tokens once and invalidates tokens and agents when a collaborator is suspended', async () => {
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
    const rotatedCookie = refreshCookie(refreshed.headers).split(';')[0];

    await http()
      .post('/auth/logout')
      .set('Cookie', originalCookie)
      .set('x-bktraffic-csrf', '1')
      .expect(204);
    for (const response of [loginResponse, refreshed]) {
      await http()
        .post('/agents')
        .auth(response.body.access_token as string, { type: 'bearer' })
        .expect(401);
    }
    await http()
      .post('/auth/refresh')
      .set('Cookie', rotatedCookie)
      .set('x-bktraffic-csrf', '1')
      .expect(401);
    await provision(collaborator);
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

  it('registers one zero-quota collaborator on concurrent Google callbacks', async () => {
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
      role: UserRole.COLLABORATOR,
      status: 'ACTIVE',
      maxAgentsAllowed: 0,
    });
    expect(await users.countDocuments({ email: user.email })).toBe(1);
    await http()
      .post('/agents')
      .auth(callback.body.access_token as string, { type: 'bearer' })
      .expect(403);
  });

  it('rejects an email collision with an existing password account', async () => {
    await googleCallback('google-collision-code').expect(409);
    expect(await users.exists({ googleSubject: '987654321' })).toBeNull();
    await login('owner@example.com');
  });

  it('queues one Free Tier request and activates quota only after a single admin approval', async () => {
    const callback = await googleCallback('google-new-code').expect(200);
    const token = callback.body.access_token as string;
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
          text: expect.stringContaining('new-google@example.com'),
        }),
      );
      await http().post('/agents').auth(token, { type: 'bearer' }).expect(403);

      const user = await users
        .findOne({ email: 'new-google@example.com' })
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
          text: expect.any(String),
        }),
      );
      expect(sendMail).toHaveBeenCalledTimes(2);
      expect((await listRequests().expect(200)).body).toEqual({
        requests: [],
        nextCursor: null,
      });
      expect((await enroll().expect(400)).body).toMatchObject({
        message: 'User is already enrolled or has a higher tier',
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
      await http().post('/agents').auth(token, { type: 'bearer' }).expect(403);
    } finally {
      finishDelivery();
    }
  });

  it('upgrades Free to Plus without stacking, then cancels the active package', async () => {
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
    const freeId = free.body.subscriptionId as string;
    await approve(freeId).expect(200);
    const firstAgent = await provision(token);

    const withdrawn = await requestPlan('PLUS').expect(202);
    const withdrawnId = withdrawn.body.subscriptionId as string;
    await cancel(withdrawnId)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'CANCELLED',
          maxAgentsAllowed: 1,
        });
      });
    await approve(withdrawnId).expect(404);

    const plus = await requestPlan('PLUS').expect(202);
    const plusId = plus.body.subscriptionId as string;
    expect(plus.body).toMatchObject({
      plan: 'PLUS',
      status: 'PENDING',
      maxAgentsAllowed: 1,
    });
    await http().post('/agents').auth(token, bearer).expect(403);
    await approve(plusId)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          plan: 'PLUS',
          status: 'ACTIVE',
          maxAgentsAllowed: 10,
        });
      });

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
    for (let active = 1; active < 10; active++) await provision(token);
    await http().post('/agents').auth(token, bearer).expect(403);

    await cancel(plusId, collaborator).expect(404);
    await cancel(plusId)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'CANCELLED',
          maxAgentsAllowed: 0,
        });
      });
    await cancel(plusId).expect(200);
    await http().post('/agents').auth(token, bearer).expect(403);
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
    const newFreeId = newFree.body.subscriptionId as string;
    await approve(newFreeId).expect(200);
    await cancel(newFreeId)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'CANCELLED',
          maxAgentsAllowed: 0,
        });
      });
  });

  it('signs in a pre-linked Google account by its verified subject', async () => {
    const accountId = randomUUID();
    await users.create({
      _id: accountId,
      role: UserRole.COLLABORATOR,
      email: 'google@example.com',
      googleSubject: '123456789',
      maxAgentsAllowed: 5,
    });
    const callback = await googleCallback('google-test-code').expect(200);
    expect(refreshCookie(callback.headers)).toContain('HttpOnly');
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
    const graph = app.get(MongoRegistrationRepository);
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
    expect(await nodes.countDocuments()).toBe(1);
    const winning = responses.find(({ status }) => status === 200)!
      .body as Registration;
    const existingNode = await nodes
      .findById(winning.managedNodes[0])
      .orFail()
      .lean();
    const losingAgent = winning.agentId === first.agentId ? second : first;
    const graph = app.get(MongoRegistrationRepository);
    await expect(
      graph.mutateGraph((session) =>
        graph.saveRegistration(
          losingAgent.agentId,
          [existingNode._id],
          [existingNode],
          session,
        ),
      ),
    ).rejects.toMatchObject({ code: 11000 });
    expect(await agents.findById(losingAgent.agentId).lean()).toMatchObject({
      managedNodes: [],
      status: AgentStatus.OFFLINE,
    });
  });

  it('retains previous coverage and keeps shared nodes until their last reference is removed', async () => {
    const first = await provision();
    const second = await provision();
    const registration = (await register(first).expect(200))
      .body as Registration;
    const other = (await register(second, [firstPath, secondPath]).expect(200))
      .body as Registration;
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
    const agent = await provision();
    const other = await provision();
    const {
      managedNodes: [firstNode, secondNode],
    } = (await register(agent, [firstPath, secondPath]).expect(200))
      .body as Registration;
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
    });
    const stored = await submissions.find({ agentId: agent.agentId }).lean();
    expect(stored).toEqual(
      expect.arrayContaining(
        [firstNode, secondNode].map((nodeId) =>
          expect.objectContaining({
            agentId: agent.agentId,
            nodeId,
            predictedSpeed: 45.5,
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
    await register(agent).expect(429);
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
          { ...prediction(nodeId), timestamp: new Date(timestamp) },
        ],
      }),
    ).rejects.toMatchObject({ status: 403 });
    const submissions = app.get<Model<NodeSubmissionEntity>>(
      getModelToken(NodeSubmissionEntity.name),
    );
    expect(await submissions.countDocuments()).toBe(0);
  });

  it('preserves legacy node reads and hides agent details from other collaborators', async () => {
    const agent = await provision();
    const {
      managedNodes: [nodeId],
    } = (await register(agent).expect(200)).body as Registration;
    const url = `/topology/agents/${agent.agentId}`;
    expect(
      (await http().get(url).auth(collaborator, { type: 'bearer' }).expect(200))
        .body.nodes,
    ).toEqual([
      { _id: nodeId, h3Cells: expect.any(Array), coordinates: firstPath },
    ]);

    await nodes.updateOne({ _id: nodeId }, { $unset: { coordinates: 1 } });
    expect(
      (await http().get(url).auth(admin, { type: 'bearer' }).expect(200)).body
        .nodes,
    ).toEqual([{ _id: nodeId, h3Cells: expect.any(Array) }]);

    await users.create({
      _id: randomUUID(),
      email: 'other@example.com',
      passwordHash: await hash(password),
      role: UserRole.COLLABORATOR,
    });
    const outsider = (await login('other@example.com')).body
      .access_token as string;
    await http().get(url).auth(outsider, { type: 'bearer' }).expect(404);
    await http().delete(url).auth(outsider, { type: 'bearer' }).expect(404);
  });
});
