import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { hash, verify } from 'argon2';
import { applicationConfig } from '../../config/application.config.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { passwordResetEmail } from '../notifications/email-templates.js';
import { MailService } from '../notifications/mail.module.js';
import { UserStatus } from './entities/user.entity.js';
import type { HumanPrincipal } from './guards/human-auth.guard.js';
import {
  IdentityRepository,
  type PasswordChangeProof,
} from './identity.repository.js';

const RESET_LIFETIME_MS = 15 * 60 * 1000;
const RESET_RESEND_MS = 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;

@Injectable()
export class PasswordService {
  private readonly logger = new Logger(PasswordService.name);

  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(MailService) private readonly mail: MailService,
  ) {}

  async requestReset(email: string) {
    if (!this.mail.enabled)
      throw new ServiceUnavailableException('Password reset requires SMTP.');
    const now = Date.now();
    const code = randomInt(1_000_000).toString().padStart(6, '0');
    const expiresAt = await this.identities.storePasswordReset(
      email,
      this.resetDigest(email, code),
      new Date(now),
      new Date(now + RESET_LIFETIME_MS),
      new Date(now + RESET_RESEND_MS),
      RESET_MAX_ATTEMPTS,
    );
    if (!expiresAt) return;
    const minutes = Math.ceil((expiresAt.getTime() - now) / 60_000);
    void this.mail
      .send(email, passwordResetEmail(code, minutes))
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

  async reset(code: string, newPassword: string, email?: string) {
    if (email === undefined) {
      const resetDigest = createHash('sha256').update(code).digest('hex');
      await this.replace({ resetDigest }, newPassword);
      return;
    }
    const expected = await this.identities.reservePasswordResetAttempt(email);
    const resetDigest = this.resetDigest(email, code);
    if (
      expected?.length !== resetDigest.length ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(resetDigest))
    ) {
      throw new UnauthorizedException('Invalid or expired password reset code.');
    }
    await this.replace({ email, resetDigest }, newPassword);
  }

  private resetDigest(email: string, code: string) {
    const digest = createHmac('sha256', this.config.auth.jwtSecret)
      .update(`password-reset\0${email}\0${code}`)
      .digest('hex');
    return `otp:${digest}`;
  }

  private async replace(proof: PasswordChangeProof, newPassword: string) {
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
