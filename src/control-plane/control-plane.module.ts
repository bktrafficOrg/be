import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AdminStatisticsModule } from './admin/admin-statistics.module.js';
import { AgentsModule } from './agents/agents.module.js';
import { FlModule } from './fl/fl.module.js';
import { IdentityModule } from './identity/identity.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { RateLimitModule } from './rate-limit/rate-limit.module.js';
import { SubscriptionsModule } from './subscriptions/subscriptions.module.js';
import { SubmissionsModule } from './submissions/submissions.module.js';

@Module({
  imports: [
    EventEmitterModule.forRoot({ global: true }),
    RateLimitModule,
    NotificationsModule,
    IdentityModule,
    AgentsModule,
    FlModule,
    SubmissionsModule,
    SubscriptionsModule,
    AdminStatisticsModule,
  ],
})
export class ControlPlaneModule {}
