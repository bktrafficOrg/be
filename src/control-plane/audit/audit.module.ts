import { Module, type OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AuditService } from './audit.service.js';
import { AuditLogEntity, AuditLogSchema } from './entities/audit-log.entity.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AuditLogEntity.name, schema: AuditLogSchema },
    ]),
  ],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule implements OnModuleInit {
  constructor(
    @InjectModel(AuditLogEntity.name)
    private readonly logs: Model<AuditLogEntity>,
  ) {}

  async onModuleInit() {
    await this.logs.init();
  }
}
