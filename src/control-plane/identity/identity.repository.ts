import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';
import {
  QuotaOrderEntity,
  QuotaOrderStatus,
} from '../billing/quota-order.entity.js';
import { RefreshSessionEntity } from './entities/refresh-session.entity.js';
import {
  UserEntity,
  UserRole,
  UserStatus,
  normalizeUserRole,
  storedUserRoles,
} from './entities/user.entity.js';

const PASSWORD_RESET_FIELDS = {
  passwordResetDigest: 1,
  passwordResetExpiresAt: 1,
  passwordResetAttempts: 1,
  passwordResetRetryAt: 1,
} as const;

export type PasswordChangeProof =
  | { userId: string; authVersion: number }
  | { resetDigest: string; email?: string };

@Injectable()
export class IdentityRepository {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(UserEntity.name) private readonly users: Model<UserEntity>,
    @InjectModel(RefreshSessionEntity.name)
    private readonly sessions: Model<RefreshSessionEntity>,
    @InjectModel(QuotaOrderEntity.name)
    private readonly orders: Model<QuotaOrderEntity>,
  ) {}

  async transact<T>(operation: (session: ClientSession) => Promise<T>) {
    return this.connection.transaction(operation);
  }

  listUsers(after?: string) {
    return this.users
      .find({
        role: { $in: storedUserRoles },
        ...(after && { _id: { $gt: after } }),
      })
      .read('primary')
      .sort({ _id: 1 })
      .limit(51)
      .lean()
      .exec();
  }

  async createUser(
    account: Pick<
      UserEntity,
      'email' | 'passwordHash' | 'googleSubject' | 'displayName'
    >,
    session: ClientSession,
  ) {
    return new this.users({
      _id: randomUUID(),
      ...account,
      role: UserRole.USER,
      agentQuota: 1,
    }).save({ session });
  }

  findByEmail(email: string) {
    return this.users.findOne({ email }).select('+passwordHash').lean().exec();
  }

  findByGoogleSubject(googleSubject: string) {
    return this.users.findOne({ googleSubject }).read('primary').lean().exec();
  }

  emailExists(email: string) {
    return this.users.exists({ email }).read('primary').exec();
  }

  async findActiveUser(
    userId: string,
    session?: ClientSession,
    includePassword = false,
  ) {
    const query = this.users
      .findOne({ _id: userId, status: UserStatus.ACTIVE })
      .read('primary')
      .session(session ?? null);
    if (includePassword) query.select('+passwordHash');
    const user = await query.lean().exec();
    return user && Object.assign(user, { role: normalizeUserRole(user.role) });
  }

  async updateDisplayName(
    userId: string,
    authVersion: number,
    displayName: string,
  ) {
    return this.users
      .findOneAndUpdate(
        { _id: userId, authVersion, status: UserStatus.ACTIVE },
        { $set: { displayName } },
        { returnDocument: 'after' },
      )
      .select('+passwordHash')
      .lean()
      .exec();
  }

  hasPendingQuotaOrders(userId: string, session: ClientSession) {
    return this.orders
      .exists({ userId, status: QuotaOrderStatus.PENDING_PAYMENT })
      .session(session)
      .exec();
  }

  incrementAgentQuota(
    userId: string,
    quantity: number,
    session: ClientSession,
  ) {
    return this.users
      .updateOne(
        { _id: userId },
        { $inc: { agentQuota: quantity } },
        { session },
      )
      .exec();
  }

  async deleteUser(userId: string, session: ClientSession) {
    const result = await this.users.deleteOne(
      { _id: userId, role: { $in: storedUserRoles } },
      { session },
    );
    return result.deletedCount === 1;
  }

  async deleteUserSessions(userId: string, session: ClientSession) {
    await this.sessions.deleteMany({ userId }, { session });
  }

  async storePasswordReset(
    email: string,
    digest: string,
    now: Date,
    expiresAt: Date,
    retryAt: Date,
    attempts: number,
  ) {
    const account = {
      email,
      status: UserStatus.ACTIVE,
      passwordHash: { $exists: true },
    };
    const code = { passwordResetDigest: digest, passwordResetRetryAt: retryAt };
    const options = {
      returnDocument: 'after' as const,
      projection: { passwordResetExpiresAt: 1 },
    };
    const fresh = await this.users
      .findOneAndUpdate(
        {
          ...account,
          $or: [
            { passwordResetAttempts: { $exists: false } },
            { passwordResetExpiresAt: { $lte: now } },
          ],
        },
        {
          $set: {
            ...code,
            passwordResetExpiresAt: expiresAt,
            passwordResetAttempts: attempts,
          },
        },
        options,
      )
      .lean()
      .exec();
    if (fresh) return fresh.passwordResetExpiresAt;

    // A resend changes the code, while the original expiry and attempt budget still apply.
    const resent = await this.users
      .findOneAndUpdate(
        {
          ...account,
          passwordResetExpiresAt: { $gt: now },
          passwordResetAttempts: { $gt: 0 },
          passwordResetRetryAt: { $lte: now },
        },
        { $set: code },
        options,
      )
      .lean()
      .exec();
    return resent?.passwordResetExpiresAt;
  }

  async reservePasswordResetAttempt(email: string) {
    const challenge = await this.users
      .findOneAndUpdate(
        {
          email,
          status: UserStatus.ACTIVE,
          passwordHash: { $exists: true },
          passwordResetExpiresAt: { $gt: new Date() },
          passwordResetAttempts: { $gt: 0 },
        },
        { $inc: { passwordResetAttempts: -1 } },
        { projection: { passwordResetDigest: 1 } },
      )
      .lean()
      .exec();
    return challenge?.passwordResetDigest;
  }

  changePassword(
    proof: PasswordChangeProof,
    passwordHash: string,
    session: ClientSession,
  ) {
    const filter =
      'userId' in proof
        ? { _id: proof.userId, authVersion: proof.authVersion }
        : {
            ...(proof.email && { email: proof.email }),
            passwordResetDigest: proof.resetDigest,
            passwordResetExpiresAt: { $gt: new Date() },
          };
    return this.users
      .findOneAndUpdate(
        {
          ...filter,
          status: UserStatus.ACTIVE,
          passwordHash: { $exists: true },
        },
        {
          $set: { passwordHash },
          $inc: { authVersion: 1 },
          $unset: PASSWORD_RESET_FIELDS,
        },
        { session },
      )
      .lean()
      .exec();
  }

  setUserStatus(userId: string, status: UserStatus, session: ClientSession) {
    const update =
      status === UserStatus.SUSPENDED
        ? {
            $set: { status },
            $inc: { authVersion: 1 },
            $unset: PASSWORD_RESET_FIELDS,
          }
        : { $set: { status } };
    return this.users
      .findOneAndUpdate({ _id: userId, role: { $in: storedUserRoles } }, update)
      .session(session)
      .lean()
      .exec();
  }

  async createRefreshSession(
    record: RefreshSessionEntity,
    session: ClientSession,
  ) {
    await new this.sessions(record).save({ session });
  }

  findRefreshSession(tokenDigest: string, session: ClientSession) {
    return this.sessions
      .findOne({ tokenDigest, expiresAt: { $gt: new Date() } })
      .session(session)
      .lean()
      .exec();
  }

  hasActiveSession(sessionId: string, userId: string, authVersion: number) {
    return this.sessions
      .exists({
        _id: sessionId,
        userId,
        authVersion,
        expiresAt: { $gt: new Date() },
      })
      .read('primary')
      .exec();
  }

  async rotateRefreshSession(
    sessionId: string,
    nextDigest: string,
    session: ClientSession,
    legacyTokenDigest?: string,
  ) {
    await this.sessions.updateOne(
      { _id: sessionId },
      {
        $set: {
          tokenDigest: nextDigest,
          ...(legacyTokenDigest && { legacyTokenDigest }),
        },
      },
      { session },
    );
  }

  deleteRefreshSession(
    proof: { sessionId: string } | { legacyDigest: string },
    session: ClientSession,
  ) {
    const filter =
      'sessionId' in proof
        ? { _id: proof.sessionId }
        : {
            $or: [
              { tokenDigest: proof.legacyDigest },
              { legacyTokenDigest: proof.legacyDigest },
            ],
          };
    return this.sessions
      .findOneAndDelete(filter)
      .session(session)
      .lean()
      .exec();
  }
}
