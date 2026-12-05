import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model } from 'mongoose';
import { UserEntity, UserStatus } from '../identity/entities/user.entity.js';
import {
  SubscriptionEntity,
  SubscriptionPlan,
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
    plan?: SubscriptionPlan,
  ) {
    return this.subscriptions
      .findOne({ userId, status, ...(plan && { plan }) })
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
        | 'approvedBy'
        | 'approvedAt'
        | 'paymentOrderCode'
        | 'paymentLinkExpiresAt'
        | 'paymentLinkId'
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
    approvedBy: string,
    approvedAt: Date,
    session: ClientSession,
  ) {
    await this.subscriptions.updateOne(
      { _id: subscriptionId },
      {
        $set: { status: SubscriptionStatus.ACTIVE, approvedBy, approvedAt },
      },
      { session },
    );
  }

  async end(
    subscriptionId: string,
    status:
      | SubscriptionStatus.CANCELLED
      | SubscriptionStatus.SUPERSEDED
      | SubscriptionStatus.REJECTED,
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
          $in: [SubscriptionStatus.PENDING, SubscriptionStatus.ACTIVE],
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
    await this.users.updateOne(
      { _id: userId },
      {
        $set: { maxAgentsAllowed },
        $unset: { freeTierRequestedAt: 1 },
      },
      { session },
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

  pendingRequests(
    after: string | undefined,
    limit: number,
    plan?: SubscriptionPlan,
  ) {
    // One pending request per user makes userId a stable cursor.
    return this.subscriptions
      .aggregate<{
        _id: string;
        userId: string;
        email: string;
        plan: SubscriptionPlan;
        requestedAt: Date;
        approvedAt?: Date;
        openCheckout: boolean;
      }>([
        {
          $match: {
            status: SubscriptionStatus.PENDING,
            ...(plan && { plan }),
            ...(after && { userId: { $gt: after } }),
          },
        },
        { $sort: { userId: 1 } },
        {
          $lookup: {
            from: this.users.collection.name,
            localField: 'userId',
            foreignField: '_id',
            as: 'user',
            pipeline: [
              { $match: { status: UserStatus.ACTIVE } },
              { $project: { email: 1, _id: 0 } },
            ],
          },
        },
        { $unwind: '$user' },
        { $limit: limit },
        {
          $project: {
            userId: 1,
            plan: 1,
            requestedAt: 1,
            approvedAt: 1,
            openCheckout: {
              $and: [
                { $ne: [{ $ifNull: ['$paymentOrderCode', null] }, null] },
                { $eq: [{ $ifNull: ['$paymentClosedAt', null] }, null] },
              ],
            },
            email: '$user.email',
          },
        },
      ])
      .read('primary')
      .exec();
  }
}
