import { Module } from '@nestjs/common';
import { H3CoverageService } from './h3-coverage.service.js';
import { RedisCoverageCache } from './storage/redis-coverage.cache.js';
import { TopologyStorageModule } from './storage/topology-storage.module.js';
import { TopologyPlanner } from './topology-planner.js';

@Module({
  imports: [TopologyStorageModule],
  providers: [TopologyPlanner, H3CoverageService, RedisCoverageCache],
  exports: [TopologyPlanner],
})
export class TopologyPlanningModule {}
