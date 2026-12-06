import { randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException,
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
import { AgentRepository } from '../agents/agent.repository.js';
import { hashApiKey, matchesApiKeyHash } from '../agents/api-key.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import type { HumanPrincipal } from '../identity/guards/human-auth.guard.js';
import { UsersService } from '../identity/users.service.js';
import {
  defaultFlConfig,
  flConfigSchema,
  type FlConfigPatch,
  type FlConfigSnapshot,
} from './fl-config.js';
import type { FlHeartbeatDto } from './fl.dto.js';
import type { FlServerEntity } from './fl.entities.js';
import { FlRepository } from './fl.repository.js';

export function flConfigEtag(serverId: string, version: number) {
  return `"fl-${serverId}-v${version}"`;
}

function snapshot(server: FlServerEntity): FlConfigSnapshot {
  return {
    configVersion: server.configVersion,
    training_enabled: server.training_enabled,
    ...server.config,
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
  ) {}

  async listServers() {
    const servers = await this.repository.listServers();
    const cutoff = Date.now() - this.config.flHeartbeatTimeoutSeconds * 1000;
    return servers.map((server) => ({
      serverId: server._id,
      name: server.name,
      status:
        server.lastHeartbeat && server.lastHeartbeat.getTime() >= cutoff
          ? ('ONLINE' as const)
          : ('OFFLINE' as const),
      training_enabled: server.training_enabled,
      configVersion: server.configVersion,
      appliedConfigVersion: server.appliedConfigVersion,
      lastHeartbeat: server.lastHeartbeat,
      currentRoundStatus: server.currentRoundStatus,
      currentRoundId: server.currentRoundId,
      currentModelVersion: server.currentModelVersion,
      validClientsCount: server.validClientsCount,
    }));
  }

  async registerServer(name: string, actor: HumanPrincipal) {
    const serverId = randomUUID();
    const apiKey = `bktraffic_fl_${randomBytes(32).toString('base64url')}`;
    const apiKeyHash = hashApiKey(apiKey);
    const server = await this.repository.transact(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      return this.repository.createServer(
        { _id: serverId, name, apiKeyHash, config: defaultFlConfig },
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
    const validators = ifMatch.split(',').map((tag) => tag.trim());

    return this.repository.transact(async (session) => {
      const server = await this.repository.findServer(serverId, session);
      if (!server) throw new NotFoundException('FL server not found.');
      if (!validators.includes(flConfigEtag(serverId, server.configVersion))) {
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
      const updated = await this.repository.replaceConfig(
        serverId,
        server.configVersion,
        parsed.data,
        trainingEnabled,
        session,
      );
      if (!updated)
        throw new PreconditionFailedException('FL configuration has changed.');

      const newValues = {
        configVersion: server.configVersion + 1,
        training_enabled: trainingEnabled,
        ...parsed.data,
      };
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

  async verifyAgent(apiKey: string) {
    const agent = await this.agentAuth.authenticate(apiKey);
    if (!agent.flTrainingAllowed) {
      throw new ForbiddenException(
        'Agent is not authorized for federated learning.',
      );
    }
    return { agentId: agent.agentId, status: 'VALID' as const };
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
