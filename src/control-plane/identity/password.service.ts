import { createHash, randomBytes } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { hash, verify } from 'argon2';
import nodemailer, { type Transporter } from 'nodemailer';
import { applicationConfig } from '../../config/application.config.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserStatus } from './entities/user.entity.js';
import type { HumanPrincipal } from './guards/human-auth.guard.js';
import { IdentityRepository } from './identity.repository.js';

const RESET_LIFETIME_MS = 15 * 60 * 1000;

function digest(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

@Injectable()
export class PasswordService {
  private readonly logger = new Logger(PasswordService.name);
  private readonly transport?: Transporter;

  constructor(
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {
    if (config.smtp) {
      this.transport = nodemailer.createTransport(
        {
          url: config.smtp.url,
          requireTLS: true,
          connectionTimeout: 5_000,
          greetingTimeout: 5_000,
          socketTimeout: 10_000,
        },
        { from: config.smtp.from },
      );
    }
  }

  async requestReset(email: string) {
    const transport = this.transport;
    if (!transport)
      throw new ServiceUnavailableException('Password reset requires SMTP.');
    const user = await this.identities.findByEmail(email);
    if (!user?.passwordHash || user.status !== UserStatus.ACTIVE) return;
    const code = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + RESET_LIFETIME_MS);
    if (
      !(await this.identities.storePasswordReset(
        user._id,
        user.authVersion,
        digest(code),
        expiresAt,
      ))
    )
      return;
    void transport
      .sendMail({
        to: user.email,
        subject: 'BKTraffic password reset',
        text: `Your password reset code is ${code}. It expires in 15 minutes. If you did not request it, ignore this email.`,
      })
      .catch(() => this.logger.error('Password reset email delivery failed.'));
  }

  async change(
    actor: HumanPrincipal,
    currentPassword: string,
    newPassword: string,
  ) {
    const user = await this.identities.findByEmail(actor.email);
    if (
      user?._id !== actor.userId ||
      user.status !== UserStatus.ACTIVE ||
      user.authVersion !== actor.authVersion ||
      !user.passwordHash ||
      !(await verify(user.passwordHash, currentPassword))
    ) {
      throw new UnauthorizedException('Invalid current password.');
    }
    await this.replace(
      { userId: actor.userId, authVersion: actor.authVersion },
      newPassword,
    );
  }

  async reset(code: string, newPassword: string) {
    await this.replace({ resetDigest: digest(code) }, newPassword);
  }

  private async replace(
    proof: { userId: string; authVersion: number } | { resetDigest: string },
    newPassword: string,
  ) {
    const passwordHash = await hash(newPassword);
    await this.identities.transact(async (session) => {
      const user = await this.identities.changePassword(
        proof,
        passwordHash,
        session,
      );
      if (!user)
        throw new UnauthorizedException(
          'Password change is no longer authorized.',
        );
      await this.identities.deleteUserSessions(user._id, session);
      await this.audit.append(
        {
          actorId: user._id,
          actorType: ActorType.HUMAN,
          action:
            'resetDigest' in proof ? 'PASSWORD_RESET' : 'PASSWORD_CHANGED',
          targetId: user._id,
        },
        session,
      );
    });
  }
}
