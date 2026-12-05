import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { applicationConfig } from '../../config/application.config.js';
import type {
  ProvisionAgentDto,
  RegisterDto,
} from '../../topology/dto/register.dto.js';
import { TopologyPlanner } from '../../topology/topology-planner.js';
import { agentHealth } from './agent-health.js';
import { OnEvent } from '@nestjs/event-emitter';
import type { ClientSession } from 'mongoose';
import { MongoRegistrationRepository } from '../../topology/storage/mongo-registration.repository.js';
import {
  activeAgentStatuses,
  type AgentEntity,
  AgentStatus,
} from './entities/agent.entity.js';
import { AgentRepository } from './agent.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { generateApiKey, hashApiKey } from './api-key.js';
import type { HumanPrincipal } from '../identity/guards/human-auth.guard.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import { UsersService } from '../identity/users.service.js';
import {
  USER_SUSPENDED,
  type UserSuspended,
} from '../identity/user-suspended.event.js';

@Injectable()
export class AgentService {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(TopologyPlanner) private readonly planner: TopologyPlanner,
    @Inject(MongoRegistrationRepository)
    private readonly graph: MongoRegistrationRepository,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private summary(agent: AgentEntity, now: number, includeNodes = false) {
    const { status, lastSubmissionAt, nodes } = this.health(agent, now);
    return {
      agentId: agent._id,
      ownerId: agent.ownerId ?? null,
      ...(agent.name && { name: agent.name }),
      ...(agent.description && { description: agent.description }),
      status: agent.status ?? AgentStatus.REVOKED,
      nodeCount: agent.managedNodes.length,
      health: { status, lastSubmissionAt, ...(includeNodes && { nodes }) },
    };
  }

  private health(agent: AgentEntity, now: number) {
    return agentHealth(agent, now, this.config.agentTimeoutMinutes * 60_000);
  }

  async list(actor: HumanPrincipal, after?: string) {
    const ownerId = actor.role === UserRole.ADMIN ? undefined : actor.userId;
    const records = await this.agents.list(ownerId, after);
    const now = Date.now();
    const agents = records
      .slice(0, 50)
      .map((agent) => this.summary(agent, now));
    return {
      agents,
      nextCursor: records.length > 50 ? agents[49].agentId : null,
    };
  }

  statistics(actor: HumanPrincipal) {
    return this.graph.transact(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const admin = user.role === UserRole.ADMIN;
      const counters = await this.agents.statistics(
        session,
        admin ? undefined : user._id,
      );
      return {
        ...counters,
        maxAgentsAllowed: admin ? null : user.maxAgentsAllowed,
      };
    });
  }

  healthOverview(actor: HumanPrincipal) {
    return this.countHealth(actor.userId);
  }

  async countHealth(ownerId?: string, session?: ClientSession) {
    const counts = {
      HEALTHY: 0,
      DEGRADED: 0,
      DISCONNECTED: 0,
      WAITING: 0,
      INACTIVE: 0,
      UNCONFIGURED: 0,
    };
    const now = Date.now();
    const agents = this.agents.healthRecords(ownerId, session);
    try {
      for await (const agent of agents)
        counts[this.health(agent, now).status] += 1;
    } finally {
      await agents.close();
    }
    return counts;
  }

  async getSummary(agentId: string, actor: HumanPrincipal) {
    const ownerId = actor.role === UserRole.ADMIN ? undefined : actor.userId;
    const agent = await this.agents.findSummary(agentId, ownerId);
    if (!agent) throw new NotFoundException('Agent not found.');
    return this.summary(agent, Date.now(), true);
  }

  async setEnabled(agentId: string, enabled: boolean, actor: HumanPrincipal) {
    return this.graph.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const ownerId = user.role === UserRole.ADMIN ? undefined : user._id;
      const agent = await this.graph.findAgentForAssignment(
        agentId,
        ownerId,
        session,
      );
      if (!agent) throw new NotFoundException('Agent not found.');
      if (!agent.status || agent.status === AgentStatus.REVOKED) {
        throw new ConflictException(
          'A revoked agent cannot be resumed or paused.',
        );
      }
      const status = enabled
        ? agent.status === AgentStatus.PAUSED
          ? AgentStatus.OFFLINE
          : agent.status
        : AgentStatus.PAUSED;
      if (status !== agent.status) {
        await this.agents.setStatus(agentId, status, session);
        await this.audit.append(
          {
            actorId: user._id,
            actorType: ActorType.HUMAN,
            action: enabled ? 'AGENT_RESUMED' : 'AGENT_PAUSED',
            targetId: agentId,
            metadata: { previousStatus: agent.status },
          },
          session,
        );
      }
      return { agentId, status };
    });
  }

  async provision(actor: HumanPrincipal, payload: ProvisionAgentDto) {
    const cells = await this.planner.prepare(payload);
    return this.graph.mutateGraph(async (session) => {
      await this.requireAgentQuota(actor.userId, session, actor.authVersion);
      const plan = await this.planner.match(payload, cells, session);
      const { nodeIds, pathNodeIds, newNodes, extendedNodes } = plan;
      const connections = new Map<string, { source: string; target: string }>();
      for (const edge of payload.connections) {
        const source = pathNodeIds[edge.source];
        const target = pathNodeIds[edge.target];
        if (source !== target)
          connections.set(`${source}:${target}`, { source, target });
      }
      const agentId = randomUUID();
      const apiKey = generateApiKey(agentId);
      await this.graph.saveNodeCoverage(plan, session);
      await this.agents.createAgent(
        {
          _id: agentId,
          ownerId: actor.userId,
          apiKeyHash: hashApiKey(apiKey),
          managedNodes: nodeIds,
          name: payload.name,
          description: payload.description,
          ...(connections.size && { connections: [...connections.values()] }),
        },
        session,
      );
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'AGENT_PROVISIONED',
          targetId: agentId,
          metadata: {
            nodeCount: nodeIds.length,
            addedNodes: newNodes.length,
            extendedNodes: extendedNodes.size,
          },
        },
        session,
      );
      return { agentId, apiKey, managedNodes: nodeIds };
    });
  }

  async registerPaths(
    agentId: string,
    actor: HumanPrincipal,
    payload: RegisterDto,
  ) {
    const cells = await this.planner.prepare(payload);
    return this.graph.mutateGraph(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.USER,
        session,
        actor.authVersion,
      );
      const agent = await this.graph.findAgentForAssignment(
        agentId,
        actor.userId,
        session,
      );
      if (!agent) throw new NotFoundException('Agent not found.');
      if (!activeAgentStatuses.includes(agent.status)) {
        throw new ConflictException(
          'Resume the agent before registering routes.',
        );
      }
      const plan = await this.planner.match(payload, cells, session);
      const apiKey =
        agent.managedNodes.length === 0 ? generateApiKey(agentId) : undefined;
      const managedNodes = await this.graph.saveRegistration(
        agentId,
        plan,
        session,
        {
          activationHash: apiKey && hashApiKey(apiKey),
          previousNodes: agent.managedNodes,
        },
      );
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'TOPOLOGY_REGISTERED',
          targetId: agentId,
          metadata: {
            addedNodes: plan.newNodes.length,
            extendedNodes: plan.extendedNodes.size,
            pathCount: payload.paths.length,
            issuedKey: Boolean(apiKey),
          },
        },
        session,
      );
      return { agentId, managedNodes, ...(apiKey && { apiKey }) };
    });
  }

  async rotateKey(agentId: string, actor: HumanPrincipal) {
    const apiKey = generateApiKey(agentId);
    const apiKeyHash = hashApiKey(apiKey);
    await this.graph.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion) {
        throw new UnauthorizedException();
      }
      const ownerId = user.role === UserRole.ADMIN ? undefined : user._id;
      if (
        !(await this.agents.replaceKey(agentId, ownerId, apiKeyHash, session))
      ) {
        throw new NotFoundException('Active agent not found.');
      }
      await this.audit.append(
        {
          actorId: user._id,
          actorType: ActorType.HUMAN,
          action: 'AGENT_KEY_ROTATED',
          targetId: agentId,
        },
        session,
      );
    });
    return { agentId, apiKey };
  }

  async enrollLegacyAgent(actorId: string, ownerId: string, agentId: string) {
    const apiKey = generateApiKey(agentId);
    const apiKeyHash = hashApiKey(apiKey);
    await this.graph.mutateGraph(async (session) => {
      await this.users.requireCurrentRole(actorId, UserRole.ADMIN, session);
      await this.requireAgentQuota(ownerId, session);
      if (
        !(await this.agents.enrollLegacyAgent(
          agentId,
          ownerId,
          apiKeyHash,
          session,
        ))
      ) {
        throw new NotFoundException('Unenrolled legacy agent not found.');
      }
      await this.audit.append(
        {
          actorId,
          actorType: ActorType.HUMAN,
          action: 'LEGACY_AGENT_ENROLLED',
          targetId: agentId,
          metadata: { ownerId },
        },
        session,
      );
    });
    return { agentId, apiKey };
  }

  @OnEvent(USER_SUSPENDED, { suppressErrors: false })
  async revokeAgents({ ownerId, actorId, session }: UserSuspended) {
    const revokedCount = await this.agents.revokeOwnedAgents(ownerId, session);
    await this.audit.append(
      {
        actorId,
        actorType: ActorType.HUMAN,
        action: 'AGENTS_REVOKED',
        targetId: ownerId,
        metadata: { revokedCount },
      },
      session,
    );
  }

  private async requireAgentQuota(
    ownerId: string,
    session: ClientSession,
    authVersion?: number,
  ) {
    const owner = await this.users.requireCurrentRole(
      ownerId,
      UserRole.USER,
      session,
      authVersion,
    );
    const activeCount = await this.agents.countActive(ownerId, session);
    if (activeCount >= owner.maxAgentsAllowed) {
      throw new ForbiddenException('Agent quota reached.');
    }
  }
}
