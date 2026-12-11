import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AdminStatisticsModule } from './admin/admin-statistics.module.js';
import { AgentsModule } from './agents/agents.module.js';
import { FlModule } from './fl/fl.module.js';
import { IdentityModule } from './identity/identity.module.js';
import { RateLimitModule } from './rate-limit/rate-limit.module.js';
import { BillingModule } from './billing/billing.module.js';
import { SubmissionsModule } from './submissions/submissions.module.js';

@Module({
  imports: [
    EventEmitterModule.forRoot({ global: true }),
    RateLimitModule,
    IdentityModule,
    AgentsModule,
    FlModule,
    SubmissionsModule,
    BillingModule,
    AdminStatisticsModule,
  ],
})
export class ControlPlaneModule {}
