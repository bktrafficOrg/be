import { Module, type OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { TopologyStorageModule } from '../../topology/storage/topology-storage.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import {
  SubscriptionEntity,
  SubscriptionSchema,
} from './entities/subscription.entity.js';
import { PayosClient } from './payos.client.js';
import { PaymentWebhookController } from './payment-webhook.controller.js';
import { SubscriptionsController } from './subscriptions.controller.js';
import { SubscriptionsRepository } from './subscriptions.repository.js';
import { SubscriptionsService } from './subscriptions.service.js';

@Module({
  imports: [
    IdentityModule,
    AuditModule,
    TopologyStorageModule,
    MongooseModule.forFeature([
      { name: SubscriptionEntity.name, schema: SubscriptionSchema },
    ]),
  ],
  controllers: [SubscriptionsController, PaymentWebhookController],
  providers: [SubscriptionsRepository, SubscriptionsService, PayosClient],
  exports: [MongooseModule],
})
export class SubscriptionsModule implements OnModuleInit {
  constructor(
    @InjectModel(SubscriptionEntity.name)
    private readonly subscriptions: Model<SubscriptionEntity>,
  ) {}

  async onModuleInit() {
    await this.subscriptions.init();
  }
}
