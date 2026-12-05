import { randomUUID } from 'node:crypto';
import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { ClientSession } from 'mongoose';
import { MongoRegistrationRepository } from '../../topology/storage/mongo-registration.repository.js';
import { AgentRepository } from './agent.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { generateApiKey, hashApiKey } from './api-key.js';
import type { HumanPrincipal } from '../identity/guards/human-auth.guard.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import { UsersService } from '../identity/users.service.js';
import {
  COLLABORATOR_SUSPENDED,
  type CollaboratorSuspended,
} from '../identity/collaborator-suspended.event.js';

@Injectable()
export class AgentService {
  constructor(
    @Inject(MongoRegistrationRepository)
    private readonly graph: MongoRegistrationRepository,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async provision(actor: HumanPrincipal) {
    const agentId = randomUUID();
    const apiKey = generateApiKey(agentId);
    const apiKeyHash = hashApiKey(apiKey);
    await this.graph.mutateGraph(async (session) => {
      await this.requireAgentQuota(actor.userId, session, actor.authVersion);
      await this.agents.createAgent(
        { _id: agentId, ownerId: actor.userId, apiKeyHash },
        session,
      );
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'AGENT_PROVISIONED',
          targetId: agentId,
        },
        session,
      );
    });
    return { agentId, apiKey };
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

  @OnEvent(COLLABORATOR_SUSPENDED, { suppressErrors: false })
  async revokeAgents({ ownerId, actorId, session }: CollaboratorSuspended) {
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
      UserRole.COLLABORATOR,
      session,
      authVersion,
    );
    const activeCount = await this.agents.countActive(ownerId, session);
    if (activeCount >= owner.maxAgentsAllowed) {
      throw new ForbiddenException('Agent quota reached.');
    }
  }
}
