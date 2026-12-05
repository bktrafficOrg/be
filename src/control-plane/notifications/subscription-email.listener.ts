import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  SUBSCRIPTION_APPROVED,
  SUBSCRIPTION_REQUESTED,
  type SubscriptionNotification,
} from '../subscriptions/subscription.events.js';
import { SubscriptionPlan } from '../subscriptions/entities/subscription.entity.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import {
  subscriptionActivatedEmail,
  subscriptionReviewEmail,
} from './email-templates.js';
import { MailService } from './mail.module.js';

@Injectable()
export class SubscriptionEmailListener {
  private readonly logger = new Logger(SubscriptionEmailListener.name);
  constructor(
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(MailService) private readonly mail: MailService,
  ) {}

  @OnEvent(SUBSCRIPTION_REQUESTED, { async: true })
  async notifyAdmins({
    subscriptionId,
    userId,
    email,
    plan,
  }: SubscriptionNotification) {
    if (!this.mail.enabled) {
      this.logger.warn(
        'Subscription request email skipped because SMTP is unconfigured.',
      );
      return;
    }

    const planName = plan === SubscriptionPlan.FREE ? 'Free Tier' : 'Plus';
    try {
      const recipients = await this.identities.findActiveAdminEmails();
      if (recipients.length === 0) {
        this.logger.warn(
          'No active admins are available to receive subscription requests.',
        );
        return;
      }
      const message = subscriptionReviewEmail(
        email,
        userId,
        subscriptionId,
        planName,
      );
      const outcome = await Promise.allSettled(
        recipients.map((to) => this.mail.send(to, message)),
      );
      if (outcome.some(({ status }) => status === 'rejected')) {
        this.logger.error(
          `Subscription request notification failed for one or more admins for user ${userId}.`,
        );
      }
    } catch {
      this.logger.error(
        `Subscription request notification failed for user ${userId}.`,
      );
    }
  }

  @OnEvent(SUBSCRIPTION_APPROVED, { async: true })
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
