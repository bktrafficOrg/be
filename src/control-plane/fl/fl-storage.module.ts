import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  FlConfigAuditEntity,
  FlConfigAuditSchema,
  FlRoundHistoryEntity,
  FlRoundHistorySchema,
  FlServerEntity,
  FlServerSchema,
} from './fl.entities.js';
import { FlRepository } from './fl.repository.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: FlServerEntity.name, schema: FlServerSchema },
      { name: FlRoundHistoryEntity.name, schema: FlRoundHistorySchema },
      { name: FlConfigAuditEntity.name, schema: FlConfigAuditSchema },
    ]),
  ],
  providers: [FlRepository],
  exports: [FlRepository],
})
export class FlStorageModule {}
