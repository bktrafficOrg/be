import { Module } from '@nestjs/common';
import { AgentsModule } from '../control-plane/agents/agents.module.js';
import { AuditModule } from '../control-plane/audit/audit.module.js';
import { IdentityModule } from '../control-plane/identity/identity.module.js';
import { TomtomModule } from '../tomtom/tomtom.module.js';
import { TopologyStorageModule } from './storage/topology-storage.module.js';
import { TopologyPlanningModule } from './topology-planning.module.js';
import { TopologyController } from './topology.controller.js';
import { TopologyService } from './topology.service.js';

@Module({
  imports: [
    AgentsModule,
    AuditModule,
    IdentityModule,
    TopologyStorageModule,
    TopologyPlanningModule,
    TomtomModule,
  ],
  controllers: [TopologyController],
  providers: [TopologyService],
})
export class TopologyModule {}
