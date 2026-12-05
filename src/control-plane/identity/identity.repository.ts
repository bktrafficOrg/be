import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';
import { RefreshSessionEntity } from './entities/refresh-session.entity.js';
import { UserEntity, UserRole, UserStatus } from './entities/user.entity.js';

@Injectable()
export class IdentityRepository {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(UserEntity.name) private readonly users: Model<UserEntity>,
    @InjectModel(RefreshSessionEntity.name)
    private readonly sessions: Model<RefreshSessionEntity>,
  ) {}

  async transact<T>(operation: (session: ClientSession) => Promise<T>) {
    return this.connection.transaction(operation, {
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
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

  async createGoogleUser(email: string, googleSubject: string) {
    return this.users.create({
      _id: randomUUID(),
      email,
      googleSubject,
      role: UserRole.COLLABORATOR,
      status: UserStatus.ACTIVE,
      maxAgentsAllowed: 0,
    });
  }

  async findActiveAdminEmails() {
    const admins = await this.users
      .find(
        { role: UserRole.ADMIN, status: UserStatus.ACTIVE },
        { _id: 0, email: 1 },
      )
      .read('primary')
      .lean()
      .exec();
    return admins.map(({ email }) => email);
  }

  findActiveUser(userId: string, session?: ClientSession) {
    return this.users
      .findOne({ _id: userId, status: UserStatus.ACTIVE })
      .read('primary')
      .session(session ?? null)
      .lean()
      .exec();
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
      .lean()
      .exec();
  }

  async deleteCollaborator(userId: string, session: ClientSession) {
    const result = await this.users.deleteOne(
      { _id: userId, role: UserRole.COLLABORATOR },
      { session },
    );
    return result.deletedCount === 1;
  }

  async deleteUserSessions(userId: string, session: ClientSession) {
    await this.sessions.deleteMany({ userId }, { session });
  }

  async storePasswordReset(
    userId: string,
    authVersion: number,
    digest: string,
    expiresAt: Date,
  ) {
    const result = await this.users.updateOne(
      {
        _id: userId,
        authVersion,
        status: UserStatus.ACTIVE,
        passwordHash: { $exists: true },
      },
      {
        $set: {
          passwordResetDigest: digest,
          passwordResetExpiresAt: expiresAt,
        },
      },
    );
    return result.matchedCount === 1;
  }

  changePassword(
    proof: { userId: string; authVersion: number } | { resetDigest: string },
    passwordHash: string,
    session: ClientSession,
  ) {
    const filter =
      'userId' in proof
        ? { _id: proof.userId, authVersion: proof.authVersion }
        : {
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
          $unset: { passwordResetDigest: 1, passwordResetExpiresAt: 1 },
        },
        { session },
      )
      .lean()
      .exec();
  }

  setCollaboratorStatus(
    userId: string,
    status: UserStatus,
    session: ClientSession,
  ) {
    const update =
      status === UserStatus.SUSPENDED
        ? { $set: { status }, $inc: { authVersion: 1 } }
        : { $set: { status } };
    return this.users
      .findOneAndUpdate({ _id: userId, role: UserRole.COLLABORATOR }, update)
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
