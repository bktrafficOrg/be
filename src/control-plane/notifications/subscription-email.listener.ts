import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  SUBSCRIPTION_ACTIVATED,
  type SubscriptionNotification,
} from '../subscriptions/subscription.events.js';
import { SubscriptionPlan } from '../subscriptions/entities/subscription.entity.js';
import { subscriptionActivatedEmail } from './email-templates.js';
import { MailService } from './mail.module.js';

@Injectable()
export class SubscriptionEmailListener {
  private readonly logger = new Logger(SubscriptionEmailListener.name);
  constructor(
    @Inject(MailService) private readonly mail: MailService,
  ) {}

  @OnEvent(SUBSCRIPTION_ACTIVATED, { async: true })
  async sendWelcomeEmail({
    userId,
    email,
    plan,
    maxAgentsAllowed,
  }: SubscriptionNotification) {
    if (!this.mail.enabled) {
      this.logger.warn(
        'Subscription email skipped because SMTP is unconfigured.',
      );
      return;
    }
    const planName = plan === SubscriptionPlan.FREE ? 'Free Tier' : 'Plus';
    try {
      await this.mail.send(
        email,
        subscriptionActivatedEmail(planName, maxAgentsAllowed),
      );
    } catch {
      this.logger.error(
        `Subscription activation email failed for user ${userId}.`,
      );
    }
  }
}
