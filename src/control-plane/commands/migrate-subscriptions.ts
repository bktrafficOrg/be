import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import { AuditLogEntity } from '../audit/entities/audit-log.entity.js';
import { UserEntity } from '../identity/entities/user.entity.js';
import {
  PLAN_QUOTAS,
  SubscriptionEntity,
  SubscriptionPlan,
  SubscriptionStatus,
} from '../subscriptions/entities/subscription.entity.js';
import { SubscriptionsRepository } from '../subscriptions/subscriptions.repository.js';

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const users = app.get<Model<UserEntity>>(getModelToken(UserEntity.name));
  const subscriptions = app.get<Model<SubscriptionEntity>>(
    getModelToken(SubscriptionEntity.name),
  );
  const logs = app.get<Model<AuditLogEntity>>(
    getModelToken(AuditLogEntity.name),
  );
  const graph = app.get(RegistrationRepository);
  const repository = app.get(SubscriptionsRepository);
  let migrated = 0;

  for await (const { _id } of users
    .find({ maxAgentsAllowed: 5 })
    .select('_id')
    .lean()
    .cursor()) {
    const changed = await graph.mutateGraph(async (session) => {
      const user = await users.findById(_id).session(session).lean().exec();
      if (
        user?.maxAgentsAllowed !== 5 ||
        (await subscriptions.exists({ userId: _id }).session(session))
      )
        return false;

      const approval = await logs
        .findOne({
          action: 'FREE_TIER_ENROLLED',
          targetId: _id,
          'metadata.subscriptionId': { $exists: false },
        })
        .sort({ createdAt: -1 })
        .session(session)
        .lean()
        .exec();
      if (!approval) return false;

      const data: Omit<SubscriptionEntity, 'expiresAt'> = {
        _id: randomUUID(),
        userId: _id,
        plan: SubscriptionPlan.FREE,
        maxAgentsAllowed: PLAN_QUOTAS.FREE,
        status: SubscriptionStatus.ACTIVE,
        approvedAt: approval.createdAt,
        approvedBy: approval.actorId,
      };
      await repository.create(data, session);
      await repository.setQuota(_id, PLAN_QUOTAS.FREE, session);
      await repository.reconcileAgentQuota(_id, PLAN_QUOTAS.FREE, session);
      return true;
    });
    if (changed) migrated++;
  }

  console.log(`Migrated ${migrated} legacy Free Tier subscription(s).`);
} finally {
  await app.close();
}
