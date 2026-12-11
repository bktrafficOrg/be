import {
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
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
  providers: [SubscriptionsService, PayosClient],
  exports: [MongooseModule],
})
export class SubscriptionsModule
  implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(SubscriptionsModule.name);
  private expiryTimer?: NodeJS.Timeout;
  private expiryTask?: Promise<void>;

  constructor(
    @InjectModel(SubscriptionEntity.name)
    private readonly subscriptions: Model<SubscriptionEntity>,
    private readonly service: SubscriptionsService,
  ) {}

  async onModuleInit() {
    await this.subscriptions.init();
  }

  async onApplicationBootstrap() {
    await this.runExpiry();
    this.expiryTimer = setInterval(() => void this.runExpiry(), 30_000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.expiryTimer);
    await this.expiryTask;
  }

  private runExpiry() {
    this.expiryTask ??= this.service
      .expirePaidSubscriptions()
      .then(() => this.service.closeCancelledCheckouts())
      .catch((error: unknown) =>
        this.logger.error(
          'Could not process subscription expiry or cancelled checkouts.',
          error,
        ),
      )
      .finally(() => {
        this.expiryTask = undefined;
      });
    return this.expiryTask;
  }
}
