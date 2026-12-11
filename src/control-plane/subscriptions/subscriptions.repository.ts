import { decode } from '../../storage/postgres-document.js';
import { postgresFor } from '../../storage/postgres-storage.js';
import { reconcilePublicAgentQuota } from '../../storage/public-agent-quota.js';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model } from 'mongoose';
import { UserEntity } from '../identity/entities/user.entity.js';
import {
  OPEN_SUBSCRIPTION_STATUSES,
  SubscriptionEntity,
  SubscriptionStatus,
} from './entities/subscription.entity.js';

@Injectable()
export class SubscriptionsRepository {
  constructor(
    @InjectModel(SubscriptionEntity.name)
    private readonly subscriptions: Model<SubscriptionEntity>,
    @InjectModel(UserEntity.name) private readonly users: Model<UserEntity>,
  ) {}

  findForUser(
    userId: string,
    status: SubscriptionStatus,
    session: ClientSession,
  ) {
    return this.subscriptions
      .findOne({ userId, status })
      .session(session)
      .lean()
      .exec();
  }

  findById(subscriptionId: string, session: ClientSession) {
    return this.subscriptions
      .findById(subscriptionId)
      .session(session)
      .lean()
      .exec();
  }

  findOpenForUser(userId: string, session: ClientSession) {
    return this.subscriptions
      .findOne({ userId, status: { $in: OPEN_SUBSCRIPTION_STATUSES } })
      .session(session)
      .lean()
      .exec();
  }

  async findOwnedForUpdate(
    subscriptionId: string,
    userId: string,
    session: ClientSession,
  ) {
    const [row] = await postgresFor(this.subscriptions.db).query<{
      document: unknown;
    }>(
      `SELECT document FROM subscriptions
       WHERE id = $1 AND document->>'userId' = $2 FOR UPDATE`,
      [subscriptionId, userId],
      session,
    );
    return row && decode<SubscriptionEntity>(row.document);
  }

  async allocatePaymentOrderCode(session: ClientSession) {
    const [row] = await postgresFor(this.subscriptions.db).query<{
      code: string;
    }>(
      `SELECT nextval('subscription_payment_order_code')::text AS code`,
      [],
      session,
    );
    return Number(row.code);
  }

  async releaseCheckoutAttempt(subscriptionId: string, attemptId: string) {
    await this.subscriptions.updateOne(
      { _id: subscriptionId, paymentCheckoutAttemptId: attemptId },
      {
        $unset: {
          paymentCheckoutAttemptId: 1,
          paymentCheckoutAttemptExpiresAt: 1,
        },
      },
    );
  }

  async create(
    record: Omit<SubscriptionEntity, 'expiresAt'>,
    session: ClientSession,
  ) {
    await new this.subscriptions(record).save({ session });
  }

  findByPaymentOrderCode(paymentOrderCode: number, session?: ClientSession) {
    return this.subscriptions
      .findOne({ paymentOrderCode })
      .read('primary')
      .session(session ?? null)
      .lean()
      .exec();
  }

  async updatePayment(
    subscriptionId: string,
    payment: Partial<
      Pick<
        SubscriptionEntity,
        | 'paymentOrderCode'
        | 'paymentOrderUnconfirmed'
        | 'paymentLinkExpiresAt'
        | 'paymentLinkId'
        | 'paymentCheckoutUrl'
        | 'paymentCheckoutAttemptId'
        | 'paymentCheckoutAttemptExpiresAt'
        | 'paymentClosedAt'
        | 'paidAt'
      >
    >,
    session: ClientSession,
  ) {
    await this.subscriptions.updateOne(
      { _id: subscriptionId },
      { $set: payment },
      { session },
    );
  }

  async activate(
    subscriptionId: string,
    maxAgentsAllowed: number,
    session: ClientSession,
  ) {
    await this.subscriptions.updateOne(
      { _id: subscriptionId },
      {
        $set: { status: SubscriptionStatus.ACTIVE, maxAgentsAllowed },
      },
      { session },
    );
  }

  async end(
    subscriptionId: string,
    status:
      | SubscriptionStatus.CANCELLED
      | SubscriptionStatus.EXPIRED
      | SubscriptionStatus.SUPERSEDED,
    endedAt: Date,
    session: ClientSession,
  ) {
    await this.subscriptions.updateOne(
      { _id: subscriptionId },
      { $set: { status, endedAt } },
      { session },
    );
  }

  async cancelCurrentForUser(userId: string, session: ClientSession) {
    await this.subscriptions.updateMany(
      {
        userId,
        status: {
          $in: [...OPEN_SUBSCRIPTION_STATUSES, SubscriptionStatus.ACTIVE],
        },
      },
      { $set: { status: SubscriptionStatus.CANCELLED, endedAt: new Date() } },
      { session },
    );
  }

  async setQuota(
    userId: string,
    maxAgentsAllowed: number,
    session: ClientSession,
  ) {
    const previous = await this.users.findOneAndUpdate(
      { _id: userId },
      {
        $set: { maxAgentsAllowed },
        $unset: { freeTierRequestedAt: 1 },
      },
      { session, returnDocument: 'before', projection: { maxAgentsAllowed: 1 } },
    ).lean().exec();
    if (previous && maxAgentsAllowed < previous.maxAgentsAllowed) {
      await postgresFor(this.users.db).query(
        reconcilePublicAgentQuota,
        [userId, maxAgentsAllowed],
        session,
      );
    }
  }

  async cancelledCheckouts(now: Date) {
    const rows = await postgresFor(this.subscriptions.db).query<{ document: unknown }>(
      `SELECT document FROM subscriptions
       WHERE document->>'status' = 'CANCELLED'
         AND document->>'paymentLinkExpiresAt' IS NOT NULL
         AND document->>'paymentClosedAt' IS NULL
         AND document->>'paidAt' IS NULL
         AND (document #>> '{paymentCheckoutAttemptExpiresAt,$date}' IS NULL
           OR document #>> '{paymentCheckoutAttemptExpiresAt,$date}' <= $1)
       ORDER BY id`,
      [now.toISOString()],
    );
    return rows.map(({ document }) => decode<SubscriptionEntity>(document));
  }

  async closeCancelledCheckout(subscriptionId: string, paymentOrderCode: number) {
    await this.subscriptions.updateOne(
      {
        _id: subscriptionId,
        status: SubscriptionStatus.CANCELLED,
        paymentOrderCode,
      },
      { $set: { paymentClosedAt: new Date(), paymentCheckoutUrl: null } },
    );
  }

  expiredPaidSubscriptions(now: Date) {
    return postgresFor(this.subscriptions.db).query<{ id: string }>(
      `SELECT id FROM subscriptions
       WHERE document->'status' = '"ACTIVE"'::jsonb
         AND document->>'plan' = 'PLUS'
         AND document #>> '{expiresAt,$date}' <= $1
       ORDER BY document #>> '{expiresAt,$date}', id`,
      [now.toISOString()],
    );
  }

  history(userId: string, before: string | undefined, limit: number) {
    return this.subscriptions
      .find({ userId, ...(before && { _id: { $lt: before } }) })
      .read('primary')
      .sort({ _id: -1 })
      .limit(limit)
      .lean()
      .exec();
  }
}
