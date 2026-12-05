import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { ClientSession } from 'mongoose';
import { MongoRegistrationRepository } from '../../topology/storage/mongo-registration.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import {
  COLLABORATOR_SUSPENDED,
  type CollaboratorSuspended,
} from './collaborator-suspended.event.js';
import type { UserEntity } from './entities/user.entity.js';
import { UserRole, UserStatus } from './entities/user.entity.js';
import type { HumanPrincipal } from './guards/human-auth.guard.js';
import { IdentityRepository } from './identity.repository.js';
export const COLLABORATOR_DELETED = 'collaborator.deleted';

export interface CollaboratorDeleted {
  userId: string;
  session: ClientSession;
}

function profile(user: UserEntity) {
  return {
    userId: user._id,
    email: user.email,
    displayName: user.displayName ?? null,
    role: user.role,
    status: user.status,
    maxAgentsAllowed: user.maxAgentsAllowed,
  };
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(MongoRegistrationRepository)
    private readonly graph: MongoRegistrationRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
  ) {}

  async getProfile(actor: HumanPrincipal) {
    const user = await this.identities.findActiveUser(actor.userId);
    if (!user || user.authVersion !== actor.authVersion)
      throw new UnauthorizedException();
    return profile(user);
  }

  async updateProfile(actor: HumanPrincipal, displayName: string) {
    const user = await this.identities.updateDisplayName(
      actor.userId,
      actor.authVersion,
      displayName,
    );
    if (!user) throw new UnauthorizedException();
    return profile(user);
  }

  async deleteAccount(
    actor: HumanPrincipal,
    userId: string,
    requiredRole: UserRole,
  ) {
    await this.graph.mutateGraph(async (session) => {
      await this.requireCurrentRole(
        actor.userId,
        requiredRole,
        session,
        actor.authVersion,
      );
      if (!(await this.identities.deleteCollaborator(userId, session))) {
        throw new NotFoundException('Collaborator not found.');
      }
      await this.identities.deleteUserSessions(userId, session);
      await this.graph.removeOwnedAgents(userId, session);
      const event: CollaboratorDeleted = { userId, session };
      await this.events.emitAsync(COLLABORATOR_DELETED, event);
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'COLLABORATOR_DELETED',
          targetId: userId,
        },
        session,
      );
    });
  }

  async updateUserStatus(
    actor: HumanPrincipal,
    userId: string,
    status: UserStatus,
  ) {
    return this.graph.mutateGraph(async (session) => {
      await this.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      const previous = await this.identities.setCollaboratorStatus(
        userId,
        status,
        session,
      );
      if (!previous) throw new NotFoundException('Collaborator not found.');
      if (status === UserStatus.SUSPENDED) {
        const event: CollaboratorSuspended = {
          ownerId: userId,
          actorId: actor.userId,
          session,
        };
        await this.events.emitAsync(COLLABORATOR_SUSPENDED, event);
      }
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'COLLABORATOR_STATUS_UPDATED',
          targetId: userId,
          metadata: { status, previousStatus: previous.status },
        },
        session,
      );
      return { userId, status };
    });
  }

  async requireCurrentRole(
    userId: string,
    role: UserRole,
    session: ClientSession,
    authVersion?: number,
  ) {
    const user = await this.identities.findActiveUser(userId, session);
    if (
      !user ||
      (authVersion !== undefined && user.authVersion !== authVersion)
    ) {
      throw new UnauthorizedException();
    }
    if (user.role !== role) throw new ForbiddenException();
    return user;
  }
}
