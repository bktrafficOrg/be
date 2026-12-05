import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import nodemailer, { type Transporter } from 'nodemailer';
import { applicationConfig } from '../../config/application.config.js';
import {
  SUBSCRIPTION_APPROVED,
  SUBSCRIPTION_REQUESTED,
  type SubscriptionNotification,
} from '../subscriptions/subscription.events.js';
import { SubscriptionPlan } from '../subscriptions/entities/subscription.entity.js';
import { IdentityRepository } from '../identity/identity.repository.js';

@Injectable()
export class SubscriptionEmailListener {
  private readonly logger = new Logger(SubscriptionEmailListener.name);
  private readonly transport?: Transporter;

  constructor(
    @Inject(applicationConfig.KEY)
    config: ConfigType<typeof applicationConfig>,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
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

  @OnEvent(SUBSCRIPTION_REQUESTED, { async: true })
  async notifyAdmins({
    subscriptionId,
    userId,
    email,
    plan,
  }: SubscriptionNotification) {
    const transport = this.transport;
    if (!transport) {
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
      const outcome = await Promise.allSettled(
        recipients.map((to) =>
          transport.sendMail({
            to,
            subject: `BKTraffic Control Plane - ${planName} Approval Requested`,
            text: [
              `${email} requested ${planName} access.`,
              `User ID: ${userId}`,
              `To approve, send POST /users/subscription-requests/${subscriptionId}/approve with an admin token.`,
            ].join('\n'),
          }),
        ),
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
    if (!this.transport) {
      this.logger.warn(
        'Subscription email skipped because SMTP is unconfigured.',
      );
      return;
    }
    const planName = plan === SubscriptionPlan.FREE ? 'Free Tier' : 'Plus';
    try {
      await this.transport.sendMail({
        to: email,
        subject: `Welcome to BKTraffic Control Plane - ${planName} Activated`,
        text: `Welcome to BKTraffic! Your ${planName} is active. Your edge agent quota is ${maxAgentsAllowed}.`,
      });
    } catch {
      this.logger.error(
        `Subscription activation email failed for user ${userId}.`,
      );
    }
  }
}
