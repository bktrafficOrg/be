import { modelCheckpointSchema } from '../../common/traffic-model.js';
import { DEFAULT_SCHEMA_VERSION } from '../../common/schema-version.js';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  PreconditionFailedException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { applicationConfig } from '../../config/application.config.js';
import { AgentAuthService } from '../agents/agent-auth.service.js';
import { AgentLeaseService, agentLeaseConflict } from '../agents/agent-lease.service.js';
import { AgentRepository } from '../agents/agent.repository.js';
import { hashApiKey, matchesApiKeyHash } from '../agents/api-key.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import type { HumanPrincipal } from '../identity/guards/human-auth.guard.js';
import { UsersService } from '../identity/users.service.js';
import {
  AccessPolicy,
  defaultFlConfig,
  flConfigSchema,
  type AdmissionMode,
  type FlConfigPatch,
  type FlConfigSnapshot,
} from './fl-config.js';
import type { FlConnectionPatchDto, FlHeartbeatDto } from './fl.dto.js';
import type { FlServerEntity } from './fl.entities.js';
import { FlRepository } from './fl.repository.js';

function generateServerKey() {
  return `bktraffic_fl_${randomBytes(32).toString('base64url')}`;
}

export function normalizeFlConfigEtag(etag: string): string {
  return etag.trim().replace(/^W\//i, '').trim().replace(/^"|"$/g, '');
}

export function flConfigEtag(serverId: string, version: number) {
  return `"fl-${serverId}-v${version}"`;
}

function snapshot(
  server: Pick<FlServerEntity, 'configVersion' | 'training_enabled' | 'admissionMode' | 'config'>,
): FlConfigSnapshot {
  const { round, fedprox, quality_gate } = server.config;
  return {
    configVersion: server.configVersion,
    training_enabled: server.training_enabled,
    admissionMode: server.admissionMode ?? 'ACCEPT_ALL',
    round: {
      min_clients: round.min_clients,
      max_clients: round.max_clients,
      round_timeout_sec: round.round_timeout_sec,
      schedule_cron: round.schedule_cron,
      schedule_timezone: round.schedule_timezone,
    },
    fedprox: {
      proximal_mu: fedprox.proximal_mu,
      learning_rate: fedprox.learning_rate,
      local_epochs: fedprox.local_epochs,
      batch_size: fedprox.batch_size,
    },
    quality_gate: {
      mode: quality_gate.mode,
      max_abs_loss: quality_gate.max_abs_loss,
      max_loss_ratio_vs_baseline: quality_gate.max_loss_ratio_vs_baseline,
    },
  };
}

function connectionDetails(server: FlServerEntity) {
  return {
    serverId: server._id,
    name: server.name,
    grpcAddr: server.grpcAddr ?? null,
    accessPolicy: server.accessPolicy ?? AccessPolicy.ACCEPT_ALL,
    whitelistedAgentIds: server.whitelistedAgentIds ?? [],
  };
}

@Injectable()
export class FlService {
  constructor(
    @Inject(FlRepository) private readonly repository: FlRepository,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(AgentAuthService) private readonly agentAuth: AgentAuthService,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(AgentLeaseService) private readonly leases: AgentLeaseService,
  ) {}

  async listServers() {
    const servers = await this.repository.listServers();
    const cutoff = Date.now() - this.config.flHeartbeatTimeoutSeconds * 1000;
    return servers.map((server) => ({
      serverId: server._id,
      name: server.name,
      schemaVersion: server.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
      status:
        server.lastHeartbeat && server.lastHeartbeat.getTime() >= cutoff
          ? ('ONLINE' as const)
          : ('OFFLINE' as const),
      training_enabled: server.training_enabled,
      admissionMode: server.admissionMode ?? 'ACCEPT_ALL',
      configVersion: server.configVersion,
      appliedConfigVersion: server.appliedConfigVersion,
      lastHeartbeat: server.lastHeartbeat,
      currentRoundStatus: server.currentRoundStatus,
      currentRoundId: server.currentRoundId,
      currentModelVersion: server.currentModelVersion,
      validClientsCount: server.validClientsCount,
    }));
  }

  async activeSchemas() {
    const cutoff = new Date(
      Date.now() - this.config.flHeartbeatTimeoutSeconds * 1000,
    );
    const servers = await this.repository.activeSchemaVersions(cutoff);
    return {
      schemaVersions: [
        ...new Set(
          servers.map(
            (server) => server.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
          ),
        ),
      ].sort(),
    };
  }

  async registerServer(
    name: string,
    actor: HumanPrincipal,
    admissionMode: AdmissionMode = 'ACCEPT_ALL',
  ) {
    const serverId = randomUUID();
    const apiKey = generateServerKey();
    const apiKeyHash = hashApiKey(apiKey);
    const server = await this.repository.transact(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      return this.repository.createServer(
        {
          _id: serverId,
          name,
          apiKeyHash,
          admissionMode,
          config: defaultFlConfig,
        },
        session,
      );
    });
    return { serverId, name, apiKey, ...snapshot(server) };
  }

  async getConfig(serverId: string) {
    const server = await this.repository.findServer(serverId);
    if (!server) throw new NotFoundException('FL server not found.');
    return { serverId, ...snapshot(server) };
  }

  async getDetails(serverId: string) {
    const server = await this.repository.findServer(serverId);
    if (!server) throw new NotFoundException('FL server not found.');
    return connectionDetails(server);
  }

  async updateConnection(
    serverId: string,
    patch: FlConnectionPatchDto,
    actor: HumanPrincipal,
  ) {
    return this.repository.transact(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      const settings: Partial<FlConnectionPatchDto> = {};
      if (patch.grpcAddr !== undefined)
        settings.grpcAddr = patch.grpcAddr?.trim() || null;
      if (patch.accessPolicy !== undefined)
        settings.accessPolicy = patch.accessPolicy;
      if (patch.whitelistedAgentIds !== undefined) {
        settings.whitelistedAgentIds = [
          ...new Set(patch.whitelistedAgentIds),
        ].sort();
        const agents = await this.agents.lockFlAccess(
          settings.whitelistedAgentIds,
          session,
        );
        if (agents.some(({ mode }) => mode === 'PRIVATE'))
          throw new ForbiddenException(
            'Private agents cannot join the FL whitelist.',
          );
      }

      const hasChanges = Object.keys(settings).length > 0;
      const server = hasChanges
        ? await this.repository.updateConnection(serverId, settings, session)
        : await this.repository.findServer(serverId, session);
      if (!server) throw new NotFoundException('FL server not found.');
      if (hasChanges) {
        await this.audit.append(
          {
            actorId: actor.userId,
            actorType: ActorType.HUMAN,
            action: 'FL_SERVER_CONNECTION_UPDATED',
            targetId: serverId,
            metadata: settings,
          },
          session,
        );
      }
      return connectionDetails(server);
    });
  }

  async remove(serverId: string, actor: HumanPrincipal) {
    await this.repository.transact(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      const server = await this.repository.findServer(serverId, session);
      if (!server) throw new NotFoundException('FL server not found.');
      const cutoff = Date.now() - this.config.flHeartbeatTimeoutSeconds * 1000;
      if (server.lastHeartbeat && server.lastHeartbeat.getTime() >= cutoff) {
        throw new ConflictException(
          'Stop the FL server and wait for it to go offline before deleting it.',
        );
      }
      await this.repository.deleteServer(serverId, session);
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'FL_SERVER_DELETED',
          targetId: serverId,
          metadata: { name: server.name },
        },
        session,
      );
    });
  }

  async rotateKey(serverId: string, actor: HumanPrincipal) {
    const apiKey = generateServerKey();
    await this.repository.transact(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      if (
        !(await this.repository.replaceServerKey(
          serverId,
          hashApiKey(apiKey),
          session,
        ))
      ) {
        throw new NotFoundException('FL server not found.');
      }
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'FL_SERVER_KEY_ROTATED',
          targetId: serverId,
        },
        session,
      );
    });
    return { serverId, apiKey };
  }

  async updateConfig(
    serverId: string,
    ifMatch: string | undefined,
    patch: FlConfigPatch,
    actor: HumanPrincipal,
  ) {
    if (ifMatch === undefined) {
      throw new HttpException(
        'If-Match is required.',
        HttpStatus.PRECONDITION_REQUIRED,
      );
    }
    const validators = ifMatch.split(',').map(normalizeFlConfigEtag);

    return this.repository.transact(async (session) => {
      const server = await this.repository.findServer(serverId, session);
      if (!server) throw new NotFoundException('FL server not found.');
      const currentEtag = normalizeFlConfigEtag(
        flConfigEtag(serverId, server.configVersion),
      );
      if (!validators.includes(currentEtag)) {
        throw new PreconditionFailedException(
          'FL configuration has changed. Fetch it again before updating.',
        );
      }
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );

      const parsed = flConfigSchema.safeParse({
        round: { ...server.config.round, ...patch.round },
        fedprox: { ...server.config.fedprox, ...patch.fedprox },
        quality_gate:
          patch.quality_gate?.mode === undefined
            ? { ...server.config.quality_gate, ...patch.quality_gate }
            : patch.quality_gate,
      });
      if (!parsed.success) {
        throw new BadRequestException(
          parsed.error.issues.map(
            ({ path, message }) => `${path.join('.')}: ${message}`,
          ),
        );
      }
      const trainingEnabled = patch.training_enabled ?? server.training_enabled;
      const admissionMode =
        patch.admissionMode ?? server.admissionMode ?? 'ACCEPT_ALL';
      const updated = await this.repository.replaceConfig(
        serverId,
        server.configVersion,
        parsed.data,
        trainingEnabled,
        admissionMode,
        session,
      );
      if (!updated)
        throw new PreconditionFailedException('FL configuration has changed.');

      const newValues = snapshot({
        configVersion: server.configVersion + 1,
        training_enabled: trainingEnabled,
        admissionMode,
        config: parsed.data,
      });
      await this.repository.appendAudit(
        {
          serverId,
          changedBy: actor.userId,
          timestamp: new Date(),
          oldValues: snapshot(server),
          newValues,
        },
        session,
      );

      return { serverId, ...newValues };
    });
  }

  async authenticateServer(serverId: string, token?: string) {
    if (!token || !/^bktraffic_fl_[a-zA-Z0-9_-]{43}$/.test(token)) {
      throw new UnauthorizedException('Invalid FL server credential.');
    }
    const server = await this.repository.findServerCredential(serverId);
    if (
      !server?.apiKeyHash ||
      !matchesApiKeyHash(hashApiKey(token), server.apiKeyHash)
    ) {
      throw new UnauthorizedException('Invalid FL server credential.');
    }
  }

  async heartbeat(serverId: string, heartbeat: FlHeartbeatDto) {
    const timestamp = new Date();
    const {
      appliedConfigVersion,
      roundStatus,
      validClientsCount,
      modelVersion,
      roundId = null,
      schemaVersion,
    } = heartbeat;
    await this.repository.transact(async (session) => {
      const server = await this.repository.findServer(serverId, session);
      if (!server) throw new NotFoundException('FL server not found.');
      if (appliedConfigVersion > server.configVersion) {
        throw new BadRequestException(
          'appliedConfigVersion exceeds the current configVersion.',
        );
      }
      if (server.lastHeartbeat && server.lastHeartbeat > timestamp) return;

      await this.repository.saveHeartbeat(
        serverId,
        {
          lastHeartbeat: timestamp,
          ...(schemaVersion !== undefined && { schemaVersion }),
          appliedConfigVersion,
          currentRoundStatus: roundStatus,
          currentRoundId: roundId,
          validClientsCount,
          currentModelVersion: modelVersion,
        },
        session,
      );

      if (
        !server.lastHeartbeat ||
        server.currentRoundStatus !== roundStatus ||
        server.currentRoundId !== roundId ||
        server.currentModelVersion !== modelVersion
      ) {
        await this.repository.appendRound(
          {
            serverId,
            timestamp,
            roundId,
            roundStatus,
            appliedConfigVersion,
            validClientsCount,
            modelVersion,
          },
          session,
        );
      }
    });
  }

  async roundHistory(serverId: string, before?: string) {
    if (!(await this.repository.exists(serverId)))
      throw new NotFoundException('FL server not found.');
    const page = await this.repository.roundHistory(serverId, before);
    if (!page) throw new BadRequestException('Invalid history cursor.');
    return page;
  }

  async auditLogs(serverId: string, before?: string) {
    if (!(await this.repository.exists(serverId)))
      throw new NotFoundException('FL server not found.');
    const page = await this.repository.auditLogs(serverId, before);
    if (!page) throw new BadRequestException('Invalid audit cursor.');
    return page;
  }

  async verifyAgent(serverId: string, apiKey: string, instanceId: string) {
    const agent = await this.agentAuth.authenticate(apiKey);
    if (!(await this.leases.verifyOwner(agent.agentId, instanceId))) {
      throw agentLeaseConflict();
    }
    const result = await this.repository.transact(async (session) => {
      const server = await this.repository.findServer(serverId, session);
      if (!server) throw new NotFoundException('FL server not found.');
      const current = await this.agents.recordConnection(
        agent.agentId,
        agent.apiKeyHash,
        session,
      );
      if (!current) throw new UnauthorizedException('Invalid API key.');
      if (!server.training_enabled) {
        return new ForbiddenException({
          code: 'FL_SERVER_PAUSED',
          message: 'FL Server is currently paused',
        });
      }
      if (current.flMode === 'PRIVATE') {
        return new ForbiddenException({
          code: 'AGENT_PRIVATE_MODE',
          message: 'Agent is configured in PRIVATE local-only mode',
        });
      }
      if ((server.schemaVersion ?? DEFAULT_SCHEMA_VERSION) !== modelCheckpointSchema(current.modelId)) {
        return new ForbiddenException({
          code: 'FL_MODEL_MISMATCH',
          message: 'The FL server does not support this traffic model.',
        });
      }
      if (
        server.accessPolicy === AccessPolicy.WHITELIST &&
        !server.whitelistedAgentIds?.includes(agent.agentId)
      ) {
        return new ForbiddenException({
          code: 'FL_AGENT_NOT_WHITELISTED',
          message: 'Agent is not on the FL server whitelist',
        });
      }
      if (
        server.admissionMode === 'MANUAL' &&
        !server.grantedAgentIds?.includes(agent.agentId)
      ) {
        return new ForbiddenException({
          code: 'FL_GRANT_PENDING',
          message: 'Agent is awaiting manual admission by FL Server',
        });
      }
      return { agentId: agent.agentId, status: 'VALID' as const };
    });
    if (result instanceof ForbiddenException) throw result;
    return result;
  }

  async listGrants(serverId: string) {
    const server = await this.repository.findServer(serverId);
    if (!server) throw new NotFoundException('FL server not found.');
    return { agentIds: server.grantedAgentIds ?? [] };
  }

  async updateGrant(
    serverId: string,
    agentId: string,
    granted: boolean,
    actor: HumanPrincipal,
  ) {
    await this.repository.transact(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      const server = await this.repository.findServer(serverId, session);
      if (!server) throw new NotFoundException('FL server not found.');
      if (server.admissionMode !== 'MANUAL')
        throw new ConflictException(
          'Set the server admission mode to MANUAL first.',
        );
      if (granted) {
        const [agent] = await this.agents.lockFlAccess([agentId], session);
        if (!agent) throw new NotFoundException('Agent not found.');
        if (agent.mode === 'PRIVATE')
          throw new ForbiddenException(
            'Private agents cannot receive FL grants.',
          );
      }
      await this.repository.setGrant(serverId, agentId, granted, session);
    });
  }

  async setAgentAccess(
    agentId: string,
    enabled: boolean,
    actor: HumanPrincipal,
  ) {
    await this.repository.transact(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      if (!(await this.agents.setFlTrainingAccess(agentId, enabled, session))) {
        throw new NotFoundException('Agent not found.');
      }
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'AGENT_FL_ACCESS_UPDATED',
          targetId: agentId,
          metadata: { enabled },
        },
        session,
      );
    });
  }
}
