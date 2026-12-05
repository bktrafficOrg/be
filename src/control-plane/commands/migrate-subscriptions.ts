import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import { MongoRegistrationRepository } from '../../topology/storage/mongo-registration.repository.js';
import { AuditLogEntity } from '../audit/entities/audit-log.entity.js';
import { UserEntity } from '../identity/entities/user.entity.js';
import {
  PLAN_QUOTAS,
  SubscriptionEntity,
  SubscriptionPlan,
  SubscriptionStatus,
} from '../subscriptions/entities/subscription.entity.js';

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const users = app.get<Model<UserEntity>>(getModelToken(UserEntity.name));
  const subscriptions = app.get<Model<SubscriptionEntity>>(
    getModelToken(SubscriptionEntity.name),
  );
  const logs = app.get<Model<AuditLogEntity>>(
    getModelToken(AuditLogEntity.name),
  );
  const graph = app.get(MongoRegistrationRepository);
  let migrated = 0;

  for await (const { _id } of users
    .find({
      $or: [
        { maxAgentsAllowed: 5 },
        { maxAgentsAllowed: 0, freeTierRequestedAt: { $exists: true } },
      ],
    })
    .select('_id')
    .lean()
    .cursor()) {
    const changed = await graph.mutateGraph(async (session) => {
      const user = await users.findById(_id).session(session).lean().exec();
      if (
        !user ||
        (await subscriptions.exists({ userId: _id }).session(session))
      )
        return false;

      const requestedAt =
        user.maxAgentsAllowed === 0 ? user.freeTierRequestedAt : undefined;
      const approval =
        user.maxAgentsAllowed === 5
          ? await logs
              .findOne({
                action: 'FREE_TIER_ENROLLED',
                targetId: _id,
                'metadata.subscriptionId': { $exists: false },
              })
              .sort({ createdAt: -1 })
              .session(session)
              .lean()
              .exec()
          : null;
      if (!requestedAt && !approval) return false;

      const data: Omit<SubscriptionEntity, 'expiresAt'> = {
        _id: randomUUID(),
        userId: _id,
        plan: SubscriptionPlan.FREE,
        maxAgentsAllowed: PLAN_QUOTAS.FREE,
        status: approval
          ? SubscriptionStatus.ACTIVE
          : SubscriptionStatus.PENDING,
        ...(approval
          ? { approvedAt: approval.createdAt, approvedBy: approval.actorId }
          : { requestedAt }),
      };
      await new subscriptions(data).save({ session });
      await users.updateOne(
        { _id },
        {
          $set: { maxAgentsAllowed: approval ? PLAN_QUOTAS.FREE : 0 },
          $unset: { freeTierRequestedAt: 1 },
        },
        { session },
      );
      return true;
    });
    if (changed) migrated++;
  }

  console.log(`Migrated ${migrated} legacy Free Tier subscription(s).`);
} finally {
  await app.close();
}
