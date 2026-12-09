import { Module } from '@nestjs/common';
import { TopologyStorageModule } from '../../topology/storage/topology-storage.module.js';
import { TopologyPlanningModule } from '../../topology/topology-planning.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { FlStorageModule } from '../fl/fl-storage.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { AgentAuthService } from './agent-auth.service.js';
import { AgentRepository } from './agent.repository.js';
import { AgentService } from './agent.service.js';
import {
  AgentNodesController,
  AgentsController,
  AgentTopologyPullController,
} from './agents.controller.js';
import { ApiKeyGuard } from './guards/api-key.guard.js';

@Module({
  imports: [
    TopologyStorageModule,
    TopologyPlanningModule,
    AuditModule,
    FlStorageModule,
    IdentityModule,
  ],
  controllers: [
    AgentsController,
    AgentNodesController,
    AgentTopologyPullController,
  ],
  providers: [
    AgentAuthService,
    AgentRepository,
    AgentService,
    ApiKeyGuard,
  ],
  exports: [AgentAuthService, AgentRepository, AgentService, ApiKeyGuard],
})
export class AgentsModule {}
