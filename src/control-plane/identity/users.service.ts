import { isDuplicateKey } from '../../storage/postgres-storage.js';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { hash } from 'argon2';
import type { ClientSession } from 'mongoose';
import type { z } from 'zod';
import type { createUserSchema } from './dto/identity.schemas.js';
import { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { USER_SUSPENDED, type UserSuspended } from './user-suspended.event.js';
import type { UserEntity } from './entities/user.entity.js';
import {
  UserRole,
  UserStatus,
  normalizeUserRole,
} from './entities/user.entity.js';
import type { HumanPrincipal } from './guards/human-auth.guard.js';
import { WelcomeEmailService } from '../notifications/welcome-email.service.js';
import type { GoogleIdentity } from './google-oauth.service.js';
import { IdentityRepository } from './identity.repository.js';
import { AgentLeaseService } from '../agents/agent-lease.service.js';
function profile(user: UserEntity, includePasswordCapability = false) {
  return {
    userId: user._id,
    email: user.email,
    displayName: user.displayName ?? null,
    role: normalizeUserRole(user.role),
    ...(includePasswordCapability && {
      hasLocalPassword: Boolean(user.passwordHash),
    }),
    status: user.status,
    agentQuota: user.agentQuota,
  };
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(RegistrationRepository)
    private readonly graph: RegistrationRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
    @Inject(WelcomeEmailService)
    private readonly welcomeEmail: WelcomeEmailService,
    @Inject(AgentLeaseService) private readonly leases: AgentLeaseService,
  ) {}

  async listUsers(after?: string) {
    const records = await this.identities.listUsers(after);
    const users = records.slice(0, 50).map((user) => profile(user));
    return { users, nextCursor: records.length > 50 ? users[49].userId : null };
  }

  createUser(actor: HumanPrincipal, input: z.infer<typeof createUserSchema>) {
    return this.registerUser(input, actor);
  }

  async registerUser(
    input: z.infer<typeof createUserSchema>,
    admin?: HumanPrincipal,
  ) {
    try {
      return profile(await this.saveNewUser(input, admin));
    } catch (error) {
      if (isDuplicateKey(error)) {
        throw new ConflictException('A user already uses this email.');
      }
      throw error;
    }
  }

  registerGoogleUser({ email, subject, displayName }: GoogleIdentity) {
    return this.saveNewUser({ email, googleSubject: subject, displayName });
  }

  registerOperatorUser(input: {
    email: string;
    password?: string;
    googleSubject?: string;
  }) {
    return this.saveNewUser(input, undefined, false);
  }

  private async saveNewUser(
    {
      email,
      password,
      googleSubject,
      displayName,
    }: {
      email: string;
      password?: string;
      googleSubject?: string;
      displayName?: string;
    },
    admin?: HumanPrincipal,
    notify = true,
  ) {
    const passwordHash =
      password === undefined ? undefined : await hash(password);
    const create = async (session: ClientSession) => {
      if (admin) {
        await this.requireCurrentRole(
          admin.userId,
          UserRole.ADMIN,
          session,
          admin.authVersion,
        );
      }
      const user = await this.identities.createUser(
        { email, passwordHash, googleSubject, displayName },
        session,
      );
      await this.audit.append(
        {
          actorId: admin?.userId ?? user._id,
          actorType: ActorType.HUMAN,
          action: 'USER_CREATED',
          targetId: user._id,
        },
        session,
      );
      return user;
    };
    const user = await (admin
      ? this.graph.mutateGraph(create)
      : this.identities.transact(create));
    if (notify) void this.welcomeEmail.send(user);
    return user;
  }

  async getProfile(actor: HumanPrincipal) {
    const user = await this.identities.findActiveUser(
      actor.userId,
      undefined,
      true,
    );
    if (!user || user.authVersion !== actor.authVersion)
      throw new UnauthorizedException();
    return profile(user, true);
  }

  async updateProfile(actor: HumanPrincipal, displayName: string) {
    const user = await this.identities.updateDisplayName(
      actor.userId,
      actor.authVersion,
      displayName,
    );
    if (!user) throw new UnauthorizedException();
    return profile(user, true);
  }

  async deleteAccount(
    actor: HumanPrincipal,
    userId: string,
    requiredRole: UserRole,
  ) {
    const removedAgentIds = await this.graph.mutateGraph(async (session) => {
      await this.requireCurrentRole(
        actor.userId,
        requiredRole,
        session,
        actor.authVersion,
      );
      if (await this.identities.hasPendingQuotaOrders(userId, session)) {
        throw new ConflictException({
          code: 'PENDING_QUOTA_ORDERS',
          message: 'Resolve pending Agent slot orders before deleting this account.',
        });
      }
      const agentIds = await this.graph.removeOwnedAgents(userId, session);
      if (!(await this.identities.deleteUser(userId, session))) {
        throw new NotFoundException('User not found.');
      }
      await this.identities.deleteUserSessions(userId, session);
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'USER_DELETED',
          targetId: userId,
        },
        session,
      );
      return agentIds;
    });
    await Promise.all(removedAgentIds.map((id) => this.leases.forceRelease(id)));
  }

  async updateUserStatus(
    actor: HumanPrincipal,
    userId: string,
    status: UserStatus,
  ) {
    const revokedAgentIds = await this.graph.mutateGraph(async (session) => {
      const revokedAgentIds: string[] = [];
      await this.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      const previous = await this.identities.setUserStatus(
        userId,
        status,
        session,
      );
      if (!previous) throw new NotFoundException('User not found.');
      if (status === UserStatus.SUSPENDED) {
        const event: UserSuspended = {
          ownerId: userId,
          actorId: actor.userId,
          session,
          revokedAgentIds,
        };
        await this.events.emitAsync(USER_SUSPENDED, event);
      }
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'USER_STATUS_UPDATED',
          targetId: userId,
          metadata: { status, previousStatus: previous.status },
        },
        session,
      );
      return revokedAgentIds;
    });
    await Promise.all(revokedAgentIds.map((id) => this.leases.forceRelease(id)));
    return { userId, status };
  }

  async requireCurrentRole(
    userId: string,
    role: UserRole,
    session: ClientSession,
    authVersion?: number,
  ) {
    const user = await this.requireActiveUser(userId, session, authVersion);
    if (user.role !== role) throw new ForbiddenException();
    return user;
  }

  async requireActiveUser(
    userId: string,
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
    return user;
  }
}
