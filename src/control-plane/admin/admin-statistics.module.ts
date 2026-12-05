import { Module } from '@nestjs/common';
import { TopologyStorageModule } from '../../topology/storage/topology-storage.module.js';
import { AgentsModule } from '../agents/agents.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module.js';
import { AdminStatisticsController } from './admin-statistics.controller.js';
import { AdminStatisticsService } from './admin-statistics.service.js';

@Module({
  imports: [
    IdentityModule,
    SubscriptionsModule,
    TopologyStorageModule,
    AgentsModule,
  ],
  controllers: [AdminStatisticsController],
  providers: [AdminStatisticsService],
})
export class AdminStatisticsModule {}
