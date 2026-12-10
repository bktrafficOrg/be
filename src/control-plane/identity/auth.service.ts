import { createHash, randomUUID } from 'node:crypto';
import {
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { verify } from 'argon2';
import { mongo } from 'mongoose';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { uuid } from '../../common/uuid.schema.js';
import type { LoginDto } from './dto/login.dto.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { type UserEntity, UserStatus } from './entities/user.entity.js';
import type { GoogleIdentity } from './google-oauth.service.js';
import { UsersService } from './users.service.js';
import { IdentityRepository } from './identity.repository.js';

const ISSUER = 'bktraffic';
const ACCESS_AUDIENCE = 'bktraffic-control-plane';
const REFRESH_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const REFRESH_AUDIENCE = 'bktraffic-refresh';
const legacyRefreshToken = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const refreshTokenSchema = z.string().min(1).max(1024);
const sessionClaimsSchema = z.object({ sid: uuid, exp: z.int() });
const accessClaimsSchema = sessionClaimsSchema.extend({
  sub: uuid,
  authVersion: z.int(),
});

// A fixed Argon2id hash equalizes password verification work for unknown accounts.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$eGNidHJhZmZpY3Bhc3NhbHQ$8JHOOyJoH59R5ft+4tBXd7m1mYOHOM3jIrFWmWmtzjg';

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(UsersService) private readonly users: UsersService,
  ) {}

  async login({ email, password }: LoginDto) {
    const user = await this.identities.findByEmail(email);
    const valid = await verify(
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
      password,
    );
    if (!valid || !user?.passwordHash || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('Invalid credentials.');
    }
    return this.startSession(user, 'PASSWORD');
  }

  async loginWithGoogle(identity: GoogleIdentity) {
    const user = await this.findOrRegisterGoogleUser(identity);
    if (user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException(
        'Google account is unavailable for sign-in.',
      );
    }
    return this.startSession(user, 'GOOGLE');
  }

  private async findOrRegisterGoogleUser(identity: GoogleIdentity) {
    const { email, subject } = identity;
    const linked = await this.identities.findByGoogleSubject(subject);
    if (linked) return linked;
    // Email can detect a collision. Only the Google subject authenticates an existing account.
    if (!(await this.identities.emailExists(email))) {
      try {
        return await this.users.registerGoogleUser(identity);
      } catch (error) {
        if (!(error instanceof mongo.MongoServerError && error.code === 11000))
          throw error;
      }
    }

    // Another callback for this subject may have created the account after our first read.
    const concurrentUser = await this.identities.findByGoogleSubject(subject);
    if (concurrentUser) return concurrentUser;
    throw new ConflictException(
      'This email is already registered. Use your existing sign-in method.',
    );
  }

  private async startSession(user: UserEntity, method: 'PASSWORD' | 'GOOGLE') {
    const sessionId = randomUUID();
    const expiresAt = new Date(Date.now() + REFRESH_LIFETIME_MS);
    const refreshToken = await this.issueRefreshToken(sessionId, expiresAt);
    await this.identities.transact(async (session) => {
      const current = await this.identities.findActiveUser(user._id, session);
      if (!current || current.authVersion !== user.authVersion) {
        throw new UnauthorizedException('Account changed during sign-in.');
      }
      await this.identities.createRefreshSession(
        {
          _id: sessionId,
          userId: user._id,
          authVersion: user.authVersion,
          tokenDigest: digest(refreshToken),
          expiresAt,
        },
        session,
      );
      await this.audit.append(
        {
          actorId: user._id,
          actorType: ActorType.HUMAN,
          action: 'AUTH_LOGIN',
          metadata: { method },
        },
        session,
      );
    });
    return {
      accessToken: await this.issueAccessToken(user, sessionId),
      refreshToken,
      expiresAt,
    };
  }

  async refresh(rawToken: string | undefined) {
    const previous = refreshTokenSchema.safeParse(rawToken);
    if (!previous.success)
      throw new UnauthorizedException('Invalid refresh token.');

    const previousDigest = digest(previous.data);
    const legacy = legacyRefreshToken.safeParse(previous.data).success;
    const { user, stored, refreshToken } = await this.identities.transact(
      async (session) => {
        const stored = await this.identities.findRefreshSession(
          previousDigest,
          session,
        );
        const user =
          stored &&
          (await this.identities.findActiveUser(stored.userId, session));
        if (!stored || !user || stored.authVersion !== user.authVersion) {
          throw new UnauthorizedException('Invalid refresh token.');
        }
        const refreshToken = await this.issueRefreshToken(
          stored._id,
          stored.expiresAt,
        );
        await this.identities.rotateRefreshSession(
          stored._id,
          digest(refreshToken),
          session,
          legacy ? previousDigest : undefined,
        );
        await this.audit.append(
          {
            actorId: user._id,
            actorType: ActorType.HUMAN,
            action: 'AUTH_REFRESHED',
          },
          session,
        );
        return { user, stored, refreshToken };
      },
    );
    return {
      accessToken: await this.issueAccessToken(user, stored._id),
      refreshToken,
      expiresAt: stored.expiresAt,
    };
  }

  async logout(rawToken: string | undefined) {
    const token = refreshTokenSchema.safeParse(rawToken);
    if (!token.success) return;

    let proof: { sessionId: string } | { legacyDigest: string };
    if (legacyRefreshToken.safeParse(token.data).success) {
      proof = { legacyDigest: digest(token.data) };
    } else {
      try {
        // The signature binds a rotated cookie to its original session for logout.
        const claims = sessionClaimsSchema.parse(
          await this.jwt.verifyAsync(token.data, {
            algorithms: ['HS256'],
            issuer: ISSUER,
            audience: REFRESH_AUDIENCE,
          }),
        );
        proof = { sessionId: claims.sid };
      } catch {
        return;
      }
    }

    await this.identities.transact(async (session) => {
      const stored = await this.identities.deleteRefreshSession(proof, session);
      if (stored) {
        await this.audit.append(
          {
            actorId: stored.userId,
            actorType: ActorType.HUMAN,
            action: 'AUTH_LOGOUT',
          },
          session,
        );
      }
    });
  }

  async authenticate(token: string) {
    let claims: z.infer<typeof accessClaimsSchema>;
    try {
      claims = accessClaimsSchema.parse(
        await this.jwt.verifyAsync(token, {
          algorithms: ['HS256'],
          issuer: ISSUER,
          audience: ACCESS_AUDIENCE,
        }),
      );
    } catch {
      throw new UnauthorizedException('Invalid access token.');
    }
    const [user, activeSession] = await Promise.all([
      this.identities.findActiveUser(claims.sub),
      this.identities.hasActiveSession(
        claims.sid,
        claims.sub,
        claims.authVersion,
      ),
    ]);
    if (!activeSession || !user || user.authVersion !== claims.authVersion) {
      throw new UnauthorizedException('Invalid access token.');
    }
    return {
      userId: user._id,
      email: user.email,
      role: user.role,
      authVersion: user.authVersion,
    };
  }

  private issueRefreshToken(sessionId: string, expiresAt: Date) {
    return this.jwt.signAsync(
      { sid: sessionId, exp: Math.floor(expiresAt.getTime() / 1000) },
      {
        algorithm: 'HS256',
        issuer: ISSUER,
        audience: REFRESH_AUDIENCE,
        jwtid: randomUUID(),
      },
    );
  }

  private issueAccessToken(user: UserEntity, sessionId: string) {
    return this.jwt.signAsync(
      { sid: sessionId, authVersion: user.authVersion },
      {
        algorithm: 'HS256',
        subject: user._id,
        expiresIn: '1h',
        issuer: ISSUER,
        audience: ACCESS_AUDIENCE,
      },
    );
  }
}
