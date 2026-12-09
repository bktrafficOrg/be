import { Module, type OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import type { ConfigType } from '@nestjs/config';
import type { Model } from 'mongoose';
import { applicationConfig } from '../../config/application.config.js';
import { ForecastModule } from '../../forecast/forecast.module.js';
import { TopologyStorageModule } from '../../topology/storage/topology-storage.module.js';
import { AgentsModule } from '../agents/agents.module.js';
import { AuditModule } from '../audit/audit.module.js';
import {
  NodeSubmissionEntity,
  NodeSubmissionSchema,
} from './entities/node-submission.entity.js';
import {
  NodeObservationEntity,
  NodeObservationSchema,
} from './entities/node-observation.entity.js';
import { ObservationService } from './observation.service.js';
import { NodeAccessGuard } from './guards/node-access.guard.js';
import { SubmissionController } from './submission.controller.js';
import { SubmissionRepository } from './submission.repository.js';
import { SubmissionService } from './submission.service.js';

@Module({
  imports: [
    AgentsModule,
    AuditModule,
    TopologyStorageModule,
    ForecastModule,
    MongooseModule.forFeature([
      { name: NodeObservationEntity.name, schema: NodeObservationSchema },
    ]),
    MongooseModule.forFeatureAsync([
      {
        name: NodeSubmissionEntity.name,
        inject: [applicationConfig.KEY],
        useFactory: (config: ConfigType<typeof applicationConfig>) => {
          const schema = NodeSubmissionSchema.clone();
          schema.index(
            { createdAt: 1 },
            { expireAfterSeconds: config.forecast.retentionSeconds },
          );
          return schema;
        },
      },
    ]),
  ],
  controllers: [SubmissionController],
  providers: [
    NodeAccessGuard,
    SubmissionRepository,
    SubmissionService,
    ObservationService,
  ],
  exports: [MongooseModule],
})
export class SubmissionsModule implements OnModuleInit {
  constructor(
    @InjectModel(NodeSubmissionEntity.name)
    private readonly submissions: Model<NodeSubmissionEntity>,
    @InjectModel(NodeObservationEntity.name)
    private readonly observations: Model<NodeObservationEntity>,
  ) {}

  async onModuleInit() {
    await Promise.all([this.submissions.init(), this.observations.init()]);
  }
}
