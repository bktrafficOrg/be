import { Module } from '@nestjs/common';
import { TopologyStorageModule } from '../../topology/storage/topology-storage.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { AgentRepository } from './agent.repository.js';
import { AgentService } from './agent.service.js';
import { AgentsController } from './agents.controller.js';
import { ApiKeyGuard } from './guards/api-key.guard.js';

@Module({
  imports: [TopologyStorageModule, AuditModule, IdentityModule],
  controllers: [AgentsController],
  providers: [AgentRepository, AgentService, ApiKeyGuard],
  exports: [AgentRepository, ApiKeyGuard],
})
export class AgentsModule {}
