import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { applicationConfig } from '../../config/application.config.js';
import type { UserEntity } from '../identity/entities/user.entity.js';
import { welcomeEmail } from './email-templates.js';
import { MailService } from './mail.module.js';

@Injectable()
export class WelcomeEmailService {
  private readonly logger = new Logger(WelcomeEmailService.name);

  constructor(
    @Inject(MailService) private readonly mail: MailService,
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  async send(
    user: Pick<
      UserEntity,
      '_id' | 'email' | 'displayName' | 'maxAgentsAllowed'
    >,
  ) {
    if (!this.mail.enabled) {
      this.logger.warn('Welcome email skipped because SMTP is unconfigured.');
      return;
    }

    try {
      await this.mail.send(
        user.email,
        welcomeEmail(
          user.displayName,
          user.maxAgentsAllowed,
          this.config.welcomeDashboardUrl,
        ),
      );
    } catch {
      this.logger.warn(`Welcome email delivery failed for user ${user._id}.`);
    }
  }
}
