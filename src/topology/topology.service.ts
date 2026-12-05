import { randomUUID } from 'node:crypto';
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
import type { ConfigType } from '@nestjs/config';
import { applicationConfig } from '../config/application.config.js';
import { activeAgentStatuses } from '../control-plane/agents/entities/agent.entity.js';
import type { RegisterDto } from './dto/register.dto.js';
import type { NodeEntity } from './entities/node.entity.js';
import { H3CoverageService } from './h3-coverage.service.js';
import { MongoRegistrationRepository } from './storage/mongo-registration.repository.js';

@Injectable()
export class TopologyService {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(H3CoverageService) private readonly h3Coverage: H3CoverageService,
    @Inject(MongoRegistrationRepository)
    private readonly registrations: MongoRegistrationRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async register(agentId: string, { paths }: RegisterDto, apiKeyHash?: string) {
    const { overlapThreshold } = this.config.topology;
    const cellsByPath = await this.h3Coverage.getCellsByPath(paths);
    const requestedCells = new Set(cellsByPath.flat());

    return this.registrations.mutateGraph(async (session) => {
      if (
        !(await this.registrations.findActiveAgent(
          agentId,
          session,
          apiKeyHash,
        ))
      ) {
        throw new UnauthorizedException('Agent is unavailable.');
      }
      const candidates = await this.registrations.findCandidates(
        [...requestedCells],
        session,
      );
      const candidateIdsByCell = new Map<string, Set<string>>();
      for (const candidate of candidates) {
        for (const cell of candidate.h3Cells) {
          if (!requestedCells.has(cell)) continue;
          let nodeIds = candidateIdsByCell.get(cell);
          if (!nodeIds) {
            nodeIds = new Set();
            candidateIdsByCell.set(cell, nodeIds);
          }
          nodeIds.add(candidate._id);
        }
      }

      const newNodes: NodeEntity[] = [];
      const managedNodes = new Set<string>();
      for (const [index, h3Cells] of cellsByPath.entries()) {
        const pathCells = new Set(h3Cells);
        const overlapCounts = new Map<string, number>();
        for (const cell of pathCells) {
          for (const nodeId of candidateIdsByCell.get(cell) ?? []) {
            overlapCounts.set(nodeId, (overlapCounts.get(nodeId) ?? 0) + 1);
          }
        }

        let bestNodeId: string | undefined;
        let bestOverlap = 0;
        for (const [nodeId, intersectionSize] of overlapCounts) {
          const overlap = intersectionSize / pathCells.size;
          if (
            overlap > bestOverlap ||
            (overlap === bestOverlap &&
              bestNodeId !== undefined &&
              nodeId < bestNodeId)
          ) {
            bestNodeId = nodeId;
            bestOverlap = overlap;
          }
        }

        if (bestNodeId && bestOverlap >= overlapThreshold) {
          managedNodes.add(bestNodeId);
          continue;
        }

        const node: NodeEntity = {
          _id: randomUUID(),
          h3Cells,
          coordinates: paths[index].map(({ lat, lng }) => [lat, lng]),
        };
        newNodes.push(node);
        managedNodes.add(node._id);
      }

      if (newNodes.length === 0) {
        throw new ConflictException(
          'Every submitted path matches an existing node.',
        );
      }

      const allManagedNodes = await this.registrations.saveRegistration(
        agentId,
        [...managedNodes],
        newNodes,
        session,
      );
      await this.audit.append(
        {
          actorId: agentId,
          actorType: ActorType.MACHINE,
          action: 'TOPOLOGY_REGISTERED',
          targetId: agentId,
          metadata: { addedNodes: newNodes.length, pathCount: paths.length },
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
    return this.registrations.mutateGraph(async (session) => {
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
        const destination = await this.registrations.findActiveAgent(
          change.toAgentId,
          session,
        );
        if (!destination)
          throw new NotFoundException('Active destination agent not found.');
        await this.registrations.setManagedNodes(
          change.toAgentId,
          [...new Set([...destination.managedNodes, change.transfer])],
          session,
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

      const added = next.filter((id) => !current.has(id));
      if (added.length > 0) {
        if (!isAdmin)
          throw new ForbiddenException(
            'Only admins can assign existing nodes by ID.',
          );
        if (!activeAgentStatuses.includes(agent.status)) {
          throw new ConflictException('The agent has been revoked.');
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
        await this.registrations.setManagedNodes(agentId, next, session);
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
  }

  async unregister(agentId: string, actor: HumanPrincipal) {
    await this.registrations.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const ownerId = user.role === UserRole.ADMIN ? undefined : actor.userId;
      if (!(await this.registrations.unregister(agentId, ownerId, session))) {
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
  }
}
