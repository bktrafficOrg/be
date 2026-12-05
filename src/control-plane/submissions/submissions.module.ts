import { Module, type OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { TopologyStorageModule } from '../../topology/storage/topology-storage.module.js';
import { AgentsModule } from '../agents/agents.module.js';
import { AuditModule } from '../audit/audit.module.js';
import {
  NodeSubmissionEntity,
  NodeSubmissionSchema,
} from './entities/node-submission.entity.js';
import { NodeAccessGuard } from './guards/node-access.guard.js';
import { SubmissionController } from './submission.controller.js';
import { SubmissionRepository } from './submission.repository.js';
import { SubmissionService } from './submission.service.js';

@Module({
  imports: [
    AgentsModule,
    AuditModule,
    TopologyStorageModule,
    MongooseModule.forFeature([
      { name: NodeSubmissionEntity.name, schema: NodeSubmissionSchema },
    ]),
  ],
  controllers: [SubmissionController],
  providers: [NodeAccessGuard, SubmissionRepository, SubmissionService],
})
export class SubmissionsModule implements OnModuleInit {
  constructor(
    @InjectModel(NodeSubmissionEntity.name)
    private readonly submissions: Model<NodeSubmissionEntity>,
  ) {}

  async onModuleInit() {
    await this.submissions.init();
  }
}
