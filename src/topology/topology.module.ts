import { Module } from '@nestjs/common';
import { AgentsModule } from '../control-plane/agents/agents.module.js';
import { AuditModule } from '../control-plane/audit/audit.module.js';
import { IdentityModule } from '../control-plane/identity/identity.module.js';
import { H3CoverageService } from './h3-coverage.service.js';
import { TopologyStorageModule } from './storage/topology-storage.module.js';
import { RedisCoverageCache } from './storage/redis-coverage.cache.js';
import { TopologyController } from './topology.controller.js';
import { TopologyService } from './topology.service.js';

@Module({
  imports: [AgentsModule, AuditModule, IdentityModule, TopologyStorageModule],
  controllers: [TopologyController],
  providers: [TopologyService, H3CoverageService, RedisCoverageCache],
})
export class TopologyModule {}
