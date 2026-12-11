import {
  Inject,
  Logger,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AgentsModule } from '../agents/agents.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import {
  BillingController,
  PaymentWebhookController,
} from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { PayosClient } from './payos.client.js';
import { QuotaOrderEntity } from './quota-order.entity.js';

@Module({
  imports: [IdentityModule, AgentsModule, AuditModule],
  controllers: [BillingController, PaymentWebhookController],
  providers: [BillingService, PayosClient],
})
export class BillingModule implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private task?: Promise<void>;

  constructor(
    @InjectModel(QuotaOrderEntity.name)
    private readonly orders: Model<QuotaOrderEntity>,
    @Inject(BillingService) private readonly billing: BillingService,
  ) {}

  async onModuleInit() {
    await this.orders.init();
    this.timer = setInterval(() => {
      this.task ??= this.billing
        .expireOrders()
        .catch((error: unknown) =>
          new Logger(BillingModule.name).error(
            'Could not reconcile expired quota orders.',
            error,
          ),
        )
        .finally(() => {
          this.task = undefined;
        });
    }, 30_000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.task;
  }
}
