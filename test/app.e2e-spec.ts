import { Test } from '@nestjs/testing';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { UnauthorizedException } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import type { NextFunction, Request, Response } from 'express';
import { RedisRateLimitStorage } from '../src/control-plane/rate-limit/rate-limit.module.js';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { Mongoose } from 'mongoose';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import {
  applicationConfig,
  parseApplicationConfig,
} from '../src/config/application.config.js';
import { FlRepository } from '../src/control-plane/fl/fl.repository.js';
import { FlService } from '../src/control-plane/fl/fl.service.js';
import {
  AccessPolicy,
  defaultFlConfig,
} from '../src/control-plane/fl/fl-config.js';
import { AgentCommandRepository } from '../src/control-plane/agents/agent-command.repository.js';
import { AgentAuthService } from '../src/control-plane/agents/agent-auth.service.js';
import { defaultLocalTrainingBuckets } from '../src/control-plane/agents/entities/agent.entity.js';
import { AgentCommand, CommandResult } from '../src/control-plane/agents/agent-command.dto.js';
import { AgentService } from '../src/control-plane/agents/agent.service.js';
import { AgentLeaseService } from '../src/control-plane/agents/agent-lease.service.js';
import { AgentRepository } from '../src/control-plane/agents/agent.repository.js';
import { AuditService } from '../src/control-plane/audit/audit.service.js';
import {
  HumanAuthGuard,
  type HumanRequest,
} from '../src/control-plane/identity/guards/human-auth.guard.js';
import { AuditLogEntity } from '../src/control-plane/audit/entities/audit-log.entity.js';
import {
  FlConfigAuditEntity,
  FlRoundHistoryEntity,
  FlServerEntity,
} from '../src/control-plane/fl/fl.entities.js';
import { QuotaOrderEntity } from '../src/control-plane/billing/quota-order.entity.js';
import { NodeObservationEntity } from '../src/control-plane/submissions/entities/node-observation.entity.js';
import { NodeSubmissionEntity } from '../src/control-plane/submissions/entities/node-submission.entity.js';
import { RefreshSessionEntity } from '../src/control-plane/identity/entities/refresh-session.entity.js';
import {
  UserEntity,
  UserRole,
} from '../src/control-plane/identity/entities/user.entity.js';
import { IdentityRepository } from '../src/control-plane/identity/identity.repository.js';
import { GoogleOAuthService } from '../src/control-plane/identity/google-oauth.service.js';
import type { NodeEntity } from '../src/topology/entities/node.entity.js';
import {
  RegistrationRepository,
  type TopologyRegistrationPlan,
} from '../src/topology/storage/registration.repository.js';
import { RedisCoverageCache } from '../src/topology/storage/redis-coverage.cache.js';
import { PlaceSuggestionsService } from '../src/map/place-suggestions.service.js';
import { TomtomService } from '../src/tomtom/tomtom.service.js';

describe('Topology HTTP API', () => {
  let app: INestApplication<App>;
  const firstAgentId = randomUUID();
  const secondAgentId = randomUUID();
  const rotatedKey = randomUUID();
  const path = [
    { lat: 10.771, lng: 106.657 },
    { lat: 10.7711, lng: 106.6571 },
  ];
  const actor = {
    userId: randomUUID(),
    email: 'admin@example.com',
    role: UserRole.ADMIN,
    authVersion: 0,
  };

  beforeEach(async () => {
    const agents = new Map<string, string[]>([
      [firstAgentId, []],
      [secondAgentId, []],
    ]);
    const nodes = new Map<string, NodeEntity>();
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getConnectionToken())
      .useValue(new Mongoose().createConnection())
      .overrideProvider(RedisRateLimitStorage)
      .useValue(new ThrottlerStorageService())
      .overrideProvider(AgentLeaseService)
      .useValue({
        ttlSeconds: 90,
        forceRelease: vi.fn(),
        verifyOwner: vi.fn().mockResolvedValue(true),
        acquireOrRotate: vi.fn().mockResolvedValue({ granted: true, token: 'test-lease' }),
      })
      .overrideProvider(AgentAuthService)
      .useValue({
        authenticate: async (key: unknown) => {
          const agentId = key === undefined || key === rotatedKey ? firstAgentId : key;
          if (agentId !== firstAgentId && agentId !== secondAgentId) {
            throw new UnauthorizedException('Invalid API key.');
          }
          return { agentId, apiKeyHash: 'test-key-hash', managedNodeIds: [] };
        },
        requireCurrentKey: vi.fn(),
        reportSchemaVersion: vi.fn(),
      })
      .overrideGuard(HumanAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest<HumanRequest>().user = actor;
          return true;
        },
      })
      .overrideProvider(AuditService)
      .useValue({ append: async () => undefined })
      .overrideProvider(IdentityRepository)
      .useValue({ findActiveUser: async () => actor })
      .overrideProvider(RegistrationRepository)
      .useValue({
        mutateGraph: async (operation: () => Promise<unknown>) => operation(),
        findActiveAgentForRegistration: async (agentId: string) => {
          const managedNodes = agents.get(agentId);
          return managedNodes && { managedNodes };
        },
        findCandidates: async (cells: string[]) => {
          const requested = new Set(cells);
          return [...nodes.values()].filter((node) =>
            node.h3Cells.some((cell) => requested.has(cell)),
          );
        },
        saveRegistration: async (
          agentId: string,
          { nodeIds, newNodes, extendedNodes }: TopologyRegistrationPlan,
        ) => {
          const managedNodes = [
            ...new Set([...(agents.get(agentId) ?? []), ...nodeIds]),
          ];
          agents.set(agentId, managedNodes);
          for (const node of newNodes) nodes.set(node._id, node);
          for (const [nodeId, cells] of extendedNodes)
            nodes.get(nodeId)?.h3Cells.push(...cells);
          return managedNodes;
        },
        findAgent: async (agentId: string) => {
          const managedNodes = agents.get(agentId);
          return (
            managedNodes && {
              agentId,
              managedNodes,
              nodes: managedNodes.map((id) => nodes.get(id)),
            }
          );
        },
        unregister: async (agentId: string) => agents.delete(agentId),
      })
      .overrideProvider(AgentCommandRepository)
      .useValue({ pending: vi.fn().mockResolvedValue([]) })
      .overrideProvider(RedisCoverageCache)
      .useValue({ get: async () => undefined, set: async () => undefined });
    for (const entity of [
      UserEntity,
      AuditLogEntity,
      NodeSubmissionEntity,
      NodeObservationEntity,
      RefreshSessionEntity,
      QuotaOrderEntity,
      FlServerEntity,
      FlRoundHistoryEntity,
      FlConfigAuditEntity,
    ]) {
      builder
        .overrideProvider(getModelToken(entity.name))
        .useValue({ init: async () => undefined });
    }

    const fixture = await builder.compile();
    app = fixture.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.headers['x-instance-id'] ??= 'test-lease';
      next();
    });
    await app.init();
  });

  it.each([
    { error: 'access_denied' },
    {
      error: 'access_denied',
      error_description: 'Consent cancelled',
      state: 'old-state',
    },
    { error: 'access_denied', code: 'unused-code' },
    { code: '' },
    {},
  ])('redirects incomplete Google callbacks to the map (%j)', async (query) => {
    const complete = vi.spyOn(app.get(GoogleOAuthService), 'complete');
    try {
      const response = await request(app.getHttpServer())
        .get('/auth/google/callback')
        .query(query)
        .expect(302)
        .expect('Location', '/')
        .expect('Cache-Control', 'no-store');

      expect(response.headers['set-cookie']).toEqual([
        expect.stringMatching(/^(?:__Host-)?google_oauth_flow=;/),
        expect.stringMatching(/^(?:__Host-)?google_oauth_flow_console=;/),
      ]);
      expect(complete).not.toHaveBeenCalled();
    } finally {
      complete.mockRestore();
    }
  });

  it('exposes only the active FL schema versions and defaults legacy servers to v1', async () => {
    const active = vi
      .spyOn(app.get(FlRepository), 'activeSchemaVersions')
      .mockResolvedValue([
        { schemaVersion: 'v2' },
        {},
        { schemaVersion: 'v2' },
      ]);
    await request(app.getHttpServer())
      .get('/fl/status')
      .expect(200, {
        schemaVersions: ['v1', 'v2'],
      });
    expect(active).toHaveBeenCalledWith(expect.any(Date));
    active.mockResolvedValue([]);
    await request(app.getHttpServer()).get('/fl/status').expect(200, {
      schemaVersions: [],
    });
  });

  it('shares a machine quota across routes and keys for each authenticated agent', async () => {
    const limit = Number(process.env.AGENT_RATE_LIMIT_PER_MINUTE ?? 25);
    const http = request(app.getHttpServer());
    const refresh = (key: string) =>
      http.get('/api/agents/me/metadata').set('x-api-key', key);
    const rotate = vi.spyOn(app.get(AgentLeaseService), 'acquireOrRotate');
    vi.spyOn(app.get(RegistrationRepository), 'findAgent')
      .mockImplementation(async (agentId) => ({
        agentId,
        flMode: 'PRIVATE',
        shareNodeData: false,
        localTrainingEpochs: 5,
        localTrainingCron: '0 3 * * *',
        autoLocalTrainEnabled: true,
        localTraining: defaultLocalTrainingBuckets(),
        schemaVersion: 'v1',
        managedNodes: [],
        nodes: [],
        topology: { nodes: {}, edge_index: [[], []] },
      }));

    await refresh('invalid-key').expect('X-RateLimit-Remaining', '119').expect(401);
    await http.post('/topology/register')
      .set('x-api-key', firstAgentId)
      .send({ path })
      .expect('X-RateLimit-Limit', String(limit))
      .expect('X-RateLimit-Remaining', String(limit - 1))
      .expect(200);
    await http.get(`/agents/${firstAgentId}/nodes`)
      .set('x-api-key', firstAgentId)
      .expect('X-RateLimit-Remaining', String(limit - 2))
      .expect(200);
    for (let count = 0; count < limit - 3; count++) {
      await refresh(firstAgentId).expect(200);
    }
    await refresh(rotatedKey).expect('X-RateLimit-Remaining', '0').expect(200);
    await refresh(rotatedKey).expect('Retry-After', /^\d+$/).expect(429);
    expect(rotate).toHaveBeenCalledTimes(limit - 2);
    await refresh(secondAgentId).expect('X-RateLimit-Remaining', String(limit - 1)).expect(200);
  });

  it('returns the authenticated topology and revalidates its ETag', async () => {
    const topology: Awaited<
      ReturnType<AgentService['pullTopology']>
    >['topology'] = {
      agentId: firstAgentId,
      schemaVersion: 'v1',
      flMode: 'PUBLIC',
      shareNodeData: true,
      localTrainingEpochs: 5,
      localTrainingCron: '0 3 * * *',
      autoLocalTrainEnabled: true,
      localTraining: { ...defaultLocalTrainingBuckets() },
      nodes: {
        0: {
          id: secondAgentId,
          name: 'Road',
          coordinates: [],
          freeFlowSpeed: 45,
          freeFlowVersion: 1,
        },
      },
      edge_index: [[], []],
      fl_servers: [
        { id: secondAgentId, name: 'FL', grpc_addr: 'fl.example:443' },
      ],
    };
    const server: Awaited<ReturnType<FlRepository['eligibleServers']>>[number] =
      {
        __v: 0,
        _id: secondAgentId,
        name: 'FL',
        grpcAddr: 'fl.example:443',
        updatedAt: new Date(0),
        accessPolicy: AccessPolicy.ACCEPT_ALL,
        whitelistedAgentIds: [],
        apiKeyHash: 'test-hash',
        training_enabled: false,
        configVersion: 1,
        appliedConfigVersion: 0,
        lastHeartbeat: null,
        currentRoundStatus: null,
        currentRoundId: null,
        currentModelVersion: null,
        validClientsCount: 0,
        config: defaultFlConfig,
      };
    vi.spyOn(app.get(FlRepository), 'eligibleServers').mockResolvedValue([
      server,
    ]);
    const node = topology.nodes[0];
    const details = {
      nodeId: node.id,
      id: node.id,
      name: node.name,
      coordinates: [],
      freeFlowSpeed: node.freeFlowSpeed,
      freeFlowVersion: node.freeFlowVersion,
      matched: undefined,
      freeFlowNeedsReview: undefined,
      speedLimit: undefined,
      roadClass: undefined,
      lengthM: undefined,
    };
    const graph: Awaited<ReturnType<AgentService['getTopology']>> = {
      agentId: firstAgentId,
      flMode: 'PUBLIC',
      shareNodeData: true,
      localTrainingEpochs: 5,
      localTrainingCron: '0 3 * * *',
      autoLocalTrainEnabled: true,
      localTraining: { ...defaultLocalTrainingBuckets() },
      schemaVersion: 'v1',
      nodes: [details],
      connections: [],
      topology: {
        nodes: { 0: { id: node.id, name: node.name } },
        edge_index: [[], []],
      },
    };
    const getTopology = vi
      .spyOn(app.get(AgentService), 'getTopology')
      .mockResolvedValue(graph);
    const get = () =>
      request(app.getHttpServer()).get('/api/agents/me/topology');
    const initial = await get()
      .expect('X-RateLimit-Limit', '25')
      .expect(200, topology);
    expect(getTopology).toHaveBeenCalledWith(firstAgentId, {
      apiKeyHash: 'test-key-hash',
    });
    expect(initial.headers.etag).toMatch(/^".+"$/);
    await get()
      .set('If-None-Match', `W/${initial.headers.etag}`)
      .expect(304, '');
    server.updatedAt = new Date(1);
    const updated = await get()
      .set('If-None-Match', initial.headers.etag)
      .expect(200, topology);
    expect(updated.headers.etag).not.toBe(initial.headers.etag);
    details.freeFlowSpeed = 50;
    node.freeFlowSpeed = 50;
    const nodeChanged = await get()
      .set('If-None-Match', updated.headers.etag)
      .expect(200, topology);
    graph.localTrainingEpochs = topology.localTrainingEpochs = 7;
    graph.localTrainingCron = topology.localTrainingCron = '15 4 * * *';
    graph.autoLocalTrainEnabled = topology.autoLocalTrainEnabled = false;
    const configChanged = await get()
      .set('If-None-Match', nodeChanged.headers.etag)
      .expect(200, topology);
    expect(configChanged.headers.etag).not.toBe(nodeChanged.headers.etag);
    await request(app.getHttpServer())
      .get('/api/agents/me/metadata')
      .expect(200, JSON.parse(JSON.stringify({ ...graph, pendingCommands: [] })));
    graph.localTraining = topology.localTraining = {
      enforceMinBuckets: false, minTrainingBuckets: 24,
    };
    const bucketConfigChanged = await get()
      .set('If-None-Match', configChanged.headers.etag)
      .expect(200, topology);
    expect(bucketConfigChanged.headers.etag).not.toBe(configChanged.headers.etag);
    graph.shareNodeData = topology.shareNodeData = false;
    const sharingChanged = await get()
      .set('If-None-Match', bucketConfigChanged.headers.etag)
      .expect(200, topology);
    expect(sharingChanged.headers.etag).not.toBe(bucketConfigChanged.headers.etag);
    server.grpcAddr = 'fl.example:50051';
    topology.fl_servers[0].grpc_addr = server.grpcAddr;
    await get()
      .set('If-None-Match', configChanged.headers.etag)
      .expect(200, topology);
  });

  it('pulls node sharing settings in PRIVATE mode without an FL server', async () => {
    const graph = app.get(RegistrationRepository);
    const find = vi
      .spyOn(graph, 'findAgent')
      .mockImplementation(async (agentId) => ({
        agentId,
        flMode: 'PRIVATE',
        shareNodeData: agentId === secondAgentId,
        localTrainingEpochs: agentId === firstAgentId ? 3 : 9,
        localTrainingCron:
          agentId === firstAgentId ? '0 3 * * *' : '15 4 * * *',
        autoLocalTrainEnabled: agentId === firstAgentId,
        localTraining: defaultLocalTrainingBuckets(),
        schemaVersion: 'v1',
        managedNodes: [],
        nodes: [],
        topology: { nodes: {}, edge_index: [[], []] },
      }));
    const servers = vi
      .spyOn(app.get(FlRepository), 'eligibleServers')
      .mockResolvedValue([]);
    const http = request(app.getHttpServer());
    for (const [agentId, localTrainingEpochs, localTrainingCron] of [
      [firstAgentId, 3, '0 3 * * *'],
      [secondAgentId, 9, '15 4 * * *'],
    ] as const) {
      const { body } = await http
        .get('/api/agents/me/metadata')
        .set('x-api-key', agentId)
        .expect(200);
      expect(body).toMatchObject({
        agentId,
        flMode: 'PRIVATE',
        shareNodeData: agentId === secondAgentId,
        localTrainingEpochs,
        localTrainingCron,
        autoLocalTrainEnabled: agentId === firstAgentId,
      });
    }
    expect(servers).not.toHaveBeenCalled();
    const { body } = await http
      .get('/api/agents/me/topology')
      .set('x-api-key', secondAgentId)
      .expect(200);
    expect(body).toMatchObject({
      agentId: secondAgentId,
      shareNodeData: true,
      localTrainingEpochs: 9,
      localTrainingCron: '15 4 * * *',
      fl_servers: [],
    });
    expect(find).toHaveBeenLastCalledWith(
      secondAgentId,
      undefined,
      false,
      'test-key-hash',
    );
  });

  it('accepts agent-local epochs and cron and rejects invalid settings', async () => {
    const update = vi
      .spyOn(app.get(AgentService), 'updateConfig')
      .mockResolvedValue({
        agentId: firstAgentId,
        flMode: 'PUBLIC',
        shareNodeData: false,
        localTrainingEpochs: 7,
        localTrainingCron: '15 4 * * *',
        autoLocalTrainEnabled: false,
        localTraining: defaultLocalTrainingBuckets(),
      });
    const patch = () =>
      request(app.getHttpServer()).patch(`/agents/${firstAgentId}/config`);
    await patch()
      .send({ localTrainingEpochs: 7, localTrainingCron: '15 4 * * *', autoLocalTrainEnabled: false, shareNodeData: false })
      .expect(200, {
        agentId: firstAgentId,
        flMode: 'PUBLIC',
        shareNodeData: false,
        localTrainingEpochs: 7,
        localTrainingCron: '15 4 * * *',
        autoLocalTrainEnabled: false,
        localTraining: defaultLocalTrainingBuckets(),
      });
    for (const value of [0, -1, 1.5, '7', null]) {
      await patch().send({ localTrainingEpochs: value }).expect(400);
    }
    await patch().send({ localTrainingCron: '60 4 * * *' }).expect(400);
    for (const value of [0, 'false', null]) {
      await patch().send({ shareNodeData: value }).expect(400);
    }
    await patch().send({}).expect(400);
    expect(update).toHaveBeenCalledExactlyOnceWith(
      firstAgentId,
      { localTrainingEpochs: 7, localTrainingCron: '15 4 * * *', autoLocalTrainEnabled: false, shareNodeData: false },
      expect.any(Object),
    );
  });

  it('validates commands and restricts acknowledgements to the addressed agent', async () => {
    const commandId = randomUUID();
    const service = app.get(AgentService);
    const enqueue = vi.spyOn(service, 'enqueueCommand').mockResolvedValue({
      commandId, command: AgentCommand.FORCE_AGGREGATE, status: 'PENDING', expiresAt: new Date(),
    });
    const acknowledge = vi.spyOn(service, 'acknowledgeCommand').mockResolvedValue();
    const path = `/agents/${firstAgentId}/commands`;
    const http = request(app.getHttpServer());

    await http.post(path).send({ command: 'UNKNOWN' }).expect(400);
    await http.post(path).send({ command: 'FORCE_AGGREGATE' }).expect(202);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      firstAgentId, AgentCommand.FORCE_AGGREGATE, expect.any(Object),
    );
    const ack = (agentId: string, status: string) =>
      http.post(`${path}/${commandId}/ack`).set('x-api-key', agentId).send({ status });
    await ack(firstAgentId, 'PENDING').expect(400);
    await ack(secondAgentId, 'FAILED').expect(403);
    await ack(firstAgentId, 'COMPLETED').expect(204);
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith(
      firstAgentId, commandId, CommandResult.COMPLETED,
    );
  });

  it('applies distinct limits to dashboard requests, authentication, and key rotation', async () => {
    const rotate = vi
      .spyOn(app.get(AgentService), 'rotateKey')
      .mockResolvedValue({ agentId: firstAgentId, apiKey: 'rotated-test-key' });
    const http = request(app.getHttpServer());
    for (let count = 0; count < 10; count++) {
      await http
        .post('/auth/login')
        .send({})
        .expect('X-RateLimit-Limit', '10')
        .expect(400);
      await http
        .post(`/agents/${firstAgentId}/rotate-key`)
        .expect('X-RateLimit-Limit', '10')
        .expect(200);
    }
    await http.post('/auth/login').send({}).expect(429);
    await http.post(`/agents/${firstAgentId}/rotate-key`).expect(429);
    expect(rotate).toHaveBeenCalledTimes(10);
    vi.spyOn(app.get(FlRepository), 'activeSchemaVersions').mockResolvedValue(
      [],
    );
    for (let count = 0; count < 120; count++) {
      await http
        .get('/fl/status')
        .expect('X-RateLimit-Limit', '120')
        .expect(200);
    }
    await http.get('/fl/status').expect(429);
  });

  it('validates FL server connection patches before updating settings', async () => {
    const details = {
      serverId: secondAgentId,
      name: 'FL',
      grpcAddr: null,
      accessPolicy: AccessPolicy.WHITELIST,
      whitelistedAgentIds: [firstAgentId],
    };
    const update = vi
      .spyOn(app.get(FlService), 'updateConnection')
      .mockResolvedValue(details);
    const patch = () =>
      request(app.getHttpServer()).patch(
        `/admin/fl-servers/${secondAgentId}/connection`,
      );
    for (const invalid of [
      { grpcAddr: 123 },
      { accessPolicy: 'MANUAL' },
      { accessPolicy: null },
      { whitelistedAgentIds: [123] },
      { whitelistedAgentIds: null },
      { training_enabled: true },
    ]) {
      await patch().send(invalid).expect(400);
    }
    expect(update).not.toHaveBeenCalled();
    const settings = {
      grpcAddr: null,
      accessPolicy: AccessPolicy.WHITELIST,
      whitelistedAgentIds: [firstAgentId],
    };
    await patch().send(settings).expect(200, details);
    expect(update).toHaveBeenCalledWith(secondAgentId, settings, actor);
  });

  it('accepts training metrics only for the authenticated agent', async () => {
    const save = vi
      .spyOn(app.get(AgentRepository), 'saveTrainingMetrics')
      .mockResolvedValue(undefined);
    const report = {
      roundId: 1,
      schemaVersion: 'v1',
      timestamp: '2026-01-01T00:00:00.000Z',
      trainLoss: 0.03,
      baselineLoss: 0.05,
      mae: 0.15,
      rmse: 0.22,
    };
    const post = () =>
      request(app.getHttpServer()).post(
        `/agents/${firstAgentId}/training-metrics`,
      );
    await post().set('x-api-key', secondAgentId).send(report).expect(403);
    await post()
      .send({ ...report, trainLoss: -1 })
      .expect(400);
    expect(save).not.toHaveBeenCalled();
    await post().send(report).expect(204);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      firstAgentId,
      'test-key-hash',
      {
        ...report,
        timestamp: new Date(report.timestamp),
      },
    );
  });

  it('validates local reports and saves them for the agent identified by the API key', async () => {
    const save = vi
      .spyOn(app.get(AgentRepository), 'saveLocalTrainingMetrics')
      .mockResolvedValue(undefined);
    const report = {
      status: 'skipped',
      epochs: 0,
      samplesCount: 0,
      baseModelVersion: 'scratch',
      trainedAt: '2026-12-10T03:00:00.000Z',
    };
    const post = () =>
      request(app.getHttpServer())
        .post('/api/agents/me/local-training-metrics')
        .set('x-api-key', secondAgentId);
    await post().send({ ...report, agentId: firstAgentId }).expect(400);
    expect(save).not.toHaveBeenCalled();
    await post().send(report).expect(204);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      secondAgentId,
      'test-key-hash',
      { ...report, trainedAt: new Date(report.trainedAt) },
    );
  });

  it('still requires OAuth state when a Google callback supplies a code', async () => {
    await request(app.getHttpServer())
      .get('/auth/google/callback')
      .query({ code: 'example-code' })
      .expect(400);
  });

  it('exposes only the runtime browser key through the public map config', async () => {
    const http = request(app.getHttpServer());
    const config = app.get<ReturnType<typeof parseApplicationConfig>>(
      applicationConfig.KEY,
    );
    config.cartoBasemapKey = 'carto-browser-test';
    await http
      .get('/map/config')
      .expect('Cache-Control', 'no-store')
      .expect(200, { cartoBasemapKey: 'carto-browser-test' });

    config.cartoBasemapKey = null;
    await http.get('/map/config').expect(200, { cartoBasemapKey: null });
  });

  it('searches for a place without a login and validates the query', async () => {
    const http = request(app.getHttpServer());
    const search = vi
      .spyOn(app.get(TomtomService), 'searchPlace')
      .mockResolvedValue({ position: { lat: 21.0285, lng: 105.8542 } });
    try {
      await http.get('/map/search').expect(400);
      await http.get('/map/search').query({ q: '   ' }).expect(400);
      await http
        .get('/map/search')
        .query({ q: 'x'.repeat(201) })
        .expect(400);
      await http
        .get('/map/search')
        .query({ q: ' Hà Nội ' })
        .expect(200, { position: { lat: 21.0285, lng: 105.8542 } });
      expect(search).toHaveBeenCalledExactlyOnceWith('Hà Nội');
    } finally {
      search.mockRestore();
    }
  });

  it('returns public place suggestions and rejects invalid queries', async () => {
    const http = request(app.getHttpServer());
    const results = [
      { id: '21.03,105.85:hanoi', label: 'Hà Nội', subLabel: 'Việt Nam' },
    ];
    const suggest = vi
      .spyOn(app.get(PlaceSuggestionsService), 'suggest')
      .mockResolvedValue(results);
    try {
      await http.get('/api/map/suggest').expect(400);
      await http.get('/api/map/suggest').query({ q: '   ' }).expect(400);
      await http
        .get('/api/map/suggest')
        .query({ q: 'x'.repeat(201) })
        .expect(400);
      await http
        .get('/api/map/suggest')
        .query({ q: ' Hà Nội ' })
        .expect('Cache-Control', 'no-store')
        .expect(200, results);
      expect(suggest).toHaveBeenCalledExactlyOnceWith('Hà Nội');
    } finally {
      suggest.mockRestore();
    }
  });

  it('validates coordinate pairs and serves the location endpoints', async () => {
    const http = request(app.getHttpServer());
    const places = app.get(PlaceSuggestionsService);
    const suggest = vi.spyOn(places, 'suggest').mockResolvedValue([]);
    const reverse = vi.spyOn(places, 'reverse').mockResolvedValue({ address: 'Hà Nội' });
    try {
      await http.get('/api/locations/suggest').query({ q: 'cafe', lat: '21' }).expect(400);
      await http.get('/api/locations/suggest').query({ q: 'cafe', lat: '21', lng: '105' }).expect(200, []);
      expect(suggest).toHaveBeenCalledWith('cafe', { lat: 21, lng: 105 });
      await http.get('/api/locations/reverse').query({ lat: '91', lng: '105' }).expect(400);
      await http.get('/api/locations/reverse').query({ lat: '', lng: '105' }).expect(400);
      await http.get('/api/locations/reverse').query({ lat: '21', lng: '105' }).expect(200, { address: 'Hà Nội' });
      expect(reverse).toHaveBeenCalledExactlyOnceWith({ lat: 21, lng: 105 });
    } finally {
      suggest.mockRestore();
      reverse.mockRestore();
    }
  });

  it('updates the authenticated agent and reuses nodes for a partially new registration', async () => {
    const http = request(app.getHttpServer());
    const first = await http
      .post('/topology/register')
      .send({ paths: [path] })
      .expect(200);
    const { agentId, managedNodes } = first.body as {
      agentId: string;
      managedNodes: string[];
    };
    expect(agentId).toBe(firstAgentId);
    await http.post('/topology/register').send({ path }).expect(200);

    const second = await http
      .post('/topology/register')
      .set('x-api-key', secondAgentId)
      .send({
        paths: [
          path,
          [
            [10.775, 106.66],
            [10.7751, 106.6601],
          ],
        ],
      })
      .expect(200);
    expect(second.body).toEqual({
      agentId: secondAgentId,
      managedNodes: [managedNodes[0], expect.any(String)],
    });
    const details = await http.get(`/topology/agents/${agentId}`).expect(200);
    expect(details.body).toEqual({
      agentId,
      managedNodes,
      nodes: [
        {
          _id: managedNodes[0],
          h3Cells: expect.any(Array),
          coordinates: path.map(({ lat, lng }) => [lat, lng]),
        },
      ],
    });
    await http.delete(`/topology/agents/${agentId}`).expect(204);
    await http.get(`/topology/agents/${agentId}`).expect(404);
    await http.delete(`/topology/agents/${agentId}`).expect(404);
    await http.get(`/topology/agents/${secondAgentId}`).expect(200);
  });

  it('rejects malformed agent IDs', async () => {
    const http = request(app.getHttpServer());
    await http.get('/topology/agents/invalid').expect(400);
    await http.delete('/topology/agents/invalid').expect(400);
  });

  it.each([
    {
      path: [
        [91, 0],
        [0, 0],
      ],
    },
    {
      path: [
        ['10', 0],
        [0, 0],
      ],
    },
    { clientId: randomUUID(), path },
    { agentId: randomUUID(), path },
    { path, paths: [path] },
    { paths: [] },
  ])('returns 400 for an invalid registration %#', async (body) => {
    await request(app.getHttpServer())
      .post('/topology/register')
      .send(body)
      .expect(400);
  });

  afterEach(async () => {
    await app.close();
  });
});
