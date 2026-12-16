import { enforceModelNodeLimit } from '../common/traffic-model.js';
import type { ConfigType } from '@nestjs/config';
import { applicationConfig } from '../config/application.config.js';
import {
  ConflictException,
  ForbiddenException,
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuditService } from '../control-plane/audit/audit.service.js';
import type { HumanPrincipal } from '../control-plane/identity/guards/human-auth.guard.js';
import { ActorType } from '../control-plane/audit/entities/audit-log.entity.js';
import { UserRole } from '../control-plane/identity/entities/user.entity.js';
import { IdentityRepository } from '../control-plane/identity/identity.repository.js';
import { quotaAgentStatuses } from '../control-plane/agents/entities/agent.entity.js';
import { AgentLeaseService } from '../control-plane/agents/agent-lease.service.js';
import type { RegisterDto } from './dto/register.dto.js';
import { TopologyPlanner } from './topology-planner.js';
import { RegistrationRepository } from './storage/registration.repository.js';

@Injectable()
export class TopologyService {
  constructor(
    @Inject(applicationConfig.KEY) private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(TopologyPlanner) private readonly planner: TopologyPlanner,
    @Inject(RegistrationRepository)
    private readonly registrations: RegistrationRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AgentLeaseService) private readonly leases: AgentLeaseService,
  ) {}

  async register(agentId: string, payload: RegisterDto, apiKeyHash?: string) {
    const cellsByPath = await this.planner.prepare(payload);
    const distinctPaths = new Map<string, { path: RegisterDto['paths'][number]; cells: string[] }>();
    for (const [index, cells] of cellsByPath.entries()) {
      const footprint = JSON.stringify([...new Set(cells)].sort());
      if (!distinctPaths.has(footprint)) distinctPaths.set(footprint, { path: payload.paths[index], cells });
    }
    const routes = [...distinctPaths.values()];

    return this.registrations.mutateGraph(async (session) => {
      const agent = await this.registrations.findActiveAgentForRegistration(agentId, session, apiKeyHash);
      if (!agent) throw new UnauthorizedException('Agent is unavailable.');
      const plan = await this.planner.match(
        { paths: routes.map(({ path }) => path) },
        routes.map(({ cells }) => cells),
        session,
        true,
      );
      const previous = new Set(agent.managedNodes);
      const requested = new Set([...previous, ...plan.nodeIds]);
      enforceModelNodeLimit(agent.modelId, requested.size);
      const nodeQuota = this.config.agentMaxManagedNodes;
      if (requested.size > nodeQuota) {
        throw new ForbiddenException({
          code: 'NODE_QUOTA_EXCEEDED',
          message: `Agent node quota exceeded (${requested.size}/${nodeQuota}).`,
          nodeQuota,
          managedNodeCount: previous.size,
          requestedNodeCount: requested.size,
        });
      }
      if (!plan.newNodes.length && !plan.extendedNodes.size) {
        if (requested.size === previous.size) return { agentId, managedNodes: agent.managedNodes };
        throw new ConflictException('Every submitted path is already covered by a matching node.');
      }
      const allManagedNodes = await this.registrations.saveRegistration(
        agentId,
        plan,
        session,
        { previousNodes: agent.managedNodes },
      );
      await this.audit.append(
        {
          actorId: agentId,
          actorType: ActorType.MACHINE,
          action: 'TOPOLOGY_REGISTERED',
          targetId: agentId,
          metadata: {
            addedNodes: plan.newNodes.length,
            extendedNodes: plan.extendedNodes.size,
            pathCount: payload.paths.length,
          },
        },
        session,
      );
      return { agentId, managedNodes: allManagedNodes };
    });
  }

  async getAgent(agentId: string, actor: HumanPrincipal) {
    const ownerId = actor.role === UserRole.ADMIN ? undefined : actor.userId;
    const agent = await this.registrations.findAgent(agentId, ownerId);
    if (!agent) throw new NotFoundException('Agent not found.');
    return agent;
  }

  async updateNodes(
    agentId: string,
    actor: HumanPrincipal,
    change:
      | { replace: string[] }
      | { add: string }
      | { remove: string }
      | { transfer: string; toAgentId: string },
  ) {
    const result = await this.registrations.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion) {
        throw new UnauthorizedException();
      }
      const isAdmin = user.role === UserRole.ADMIN;
      const agent = await this.registrations.findAgentForAssignment(
        agentId,
        isAdmin ? undefined : user._id,
        session,
      );
      if (!agent) throw new NotFoundException('Agent not found.');

      const current = new Set(agent.managedNodes);
      let next: string[];
      let toAgentId: string | undefined;
      if ('transfer' in change) {
        if (!isAdmin) throw new ForbiddenException();
        if (agentId === change.toAgentId) {
          throw new BadRequestException(
            'The destination must be a different agent.',
          );
        }
        if (!current.has(change.transfer))
          throw new NotFoundException('Node is not assigned to this agent.');
        const destination = await this.registrations.findAgentForAssignment(
          change.toAgentId,
          undefined,
          session,
        );
        if (
          !destination ||
          !destination.managedNodes.length ||
          !quotaAgentStatuses.includes(destination.status)
        )
          throw new NotFoundException('Active destination agent not found.');
        const destinationNodes = [...new Set([...destination.managedNodes, change.transfer])];
        enforceModelNodeLimit(destination.modelId, destinationNodes.length);
        await this.registrations.setManagedNodes(
          change.toAgentId,
          destinationNodes,
          session,
          [],
          destination.managedNodes.includes(change.transfer)
            ? []
            : [change.transfer],
        );
        toAgentId = change.toAgentId;
        next = agent.managedNodes.filter((id) => id !== change.transfer);
      } else if ('add' in change) {
        next = [...new Set([...agent.managedNodes, change.add])];
      } else if ('remove' in change) {
        next = agent.managedNodes.filter((id) => id !== change.remove);
      } else {
        next = [...new Set(change.replace)];
      }

      if (
        current.size &&
        !next.length &&
        agent.ownerId &&
        agent.ownerId !== user._id
      ) {
        throw new ForbiddenException(
          'Only the owner can remove the final node from this agent.',
        );
      }
      enforceModelNodeLimit(agent.modelId, next.length);
      const added = next.filter((id) => !current.has(id));
      if (added.length > 0) {
        if (!isAdmin)
          throw new ForbiddenException(
            'Only admins can assign existing nodes by ID.',
          );
        if (
          !agent.managedNodes.length ||
          !quotaAgentStatuses.includes(agent.status)
        ) {
          throw new ConflictException(
            'The agent must have registered topology and cannot be revoked.',
          );
        }
        if (
          (await this.registrations.countNodes(added, session)) !== added.length
        ) {
          throw new NotFoundException('One or more nodes do not exist.');
        }
      }

      const remaining = new Set(next);
      const removed = agent.managedNodes.filter((id) => !remaining.has(id));
      if (added.length || removed.length) {
        await this.registrations.setManagedNodes(
          agentId,
          next,
          session,
          removed,
        );
        await this.registrations.removeOrphanedNodes(removed, session);
        await this.audit.append(
          {
            actorId: user._id,
            actorType: ActorType.HUMAN,
            action: 'AGENT_NODES_UPDATED',
            targetId: agentId,
            metadata: { added, removed, ...(toAgentId && { toAgentId }) },
          },
          session,
        );
      }
      return { agentId, managedNodes: next };
    });
    if (!result.managedNodes.length) await this.leases.forceRelease(agentId);
    return result;
  }

  async unregister(agentId: string, actor: HumanPrincipal) {
    await this.registrations.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      if (!(await this.registrations.unregister(agentId, user._id, session))) {
        throw new NotFoundException('Agent not found.');
      }
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'AGENT_REMOVED',
          targetId: agentId,
        },
        session,
      );
    });
    await this.leases.forceRelease(agentId);
  }
}
