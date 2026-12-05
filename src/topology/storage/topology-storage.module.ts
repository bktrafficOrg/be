import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  AgentEntity,
  AgentSchema,
} from '../../control-plane/agents/entities/agent.entity.js';
import { NodeEntity, NodeSchema } from '../entities/node.entity.js';
import { MongoRegistrationRepository } from './mongo-registration.repository.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AgentEntity.name, schema: AgentSchema },
      { name: NodeEntity.name, schema: NodeSchema },
    ]),
  ],
  providers: [MongoRegistrationRepository],
  exports: [MongoRegistrationRepository, MongooseModule],
})
export class TopologyStorageModule {}
