import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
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
import {
  FlConfigAuditEntity,
  FlConfigAuditSchema,
  FlRoundHistoryEntity,
  FlRoundHistorySchema,
  FlServerEntity,
  FlServerSchema,
} from './fl.entities.js';
import { FlRepository } from './fl.repository.js';
import { FlService } from './fl.service.js';

@Module({
  imports: [
    AgentsModule,
    AuditModule,
    IdentityModule,
    MongooseModule.forFeature([
      { name: FlServerEntity.name, schema: FlServerSchema },
      { name: FlRoundHistoryEntity.name, schema: FlRoundHistorySchema },
      { name: FlConfigAuditEntity.name, schema: FlConfigAuditSchema },
    ]),
  ],
  controllers: [
    FlStatusController,
    AdminFlServerController,
    InternalFlServerController,
    AdminFlAgentAccessController,
  ],
  providers: [FlRepository, FlService, FlServerGuard],
})
export class FlModule {}
