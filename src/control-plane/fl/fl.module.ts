import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { FlServerGuard } from './fl-server.guard.js';
import {
  AdminFlAgentAccessController,
  AdminFlServerController,
  InternalFlServerController,
  FlStatusController,
} from './fl.controller.js';
import { FlStorageModule } from './fl-storage.module.js';
import { FlService } from './fl.service.js';

@Module({
  imports: [AgentsModule, AuditModule, IdentityModule, FlStorageModule],
  controllers: [
    FlStatusController,
    AdminFlServerController,
    InternalFlServerController,
    AdminFlAgentAccessController,
  ],
  providers: [FlService, FlServerGuard],
})
export class FlModule {}
