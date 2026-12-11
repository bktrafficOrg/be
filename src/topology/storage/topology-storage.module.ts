import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  AgentEntity,
  AgentSchema,
} from '../../control-plane/agents/entities/agent.entity.js';
import { NodeEntity, NodeSchema } from '../entities/node.entity.js';
import { RegistrationRepository } from './registration.repository.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AgentEntity.name, schema: AgentSchema },
      { name: NodeEntity.name, schema: NodeSchema },
    ]),
  ],
  providers: [RegistrationRepository],
  exports: [RegistrationRepository, MongooseModule],
})
export class TopologyStorageModule {}
