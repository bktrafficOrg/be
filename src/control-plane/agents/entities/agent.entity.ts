import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { HydratedDocument } from 'mongoose';
import { UserEntity } from '../../identity/entities/user.entity.js';
import { NodeEntity } from '../../../topology/entities/node.entity.js';

export enum AgentStatus {
  ONLINE = 'ONLINE',
  OFFLINE = 'OFFLINE',
  REVOKED = 'REVOKED',
}

export const activeAgentStatuses = [AgentStatus.ONLINE, AgentStatus.OFFLINE];

function requiresCredentials(this: AgentEntity) {
  return this.status !== AgentStatus.REVOKED;
}

@Schema({ collection: 'agents', timestamps: true, versionKey: false })
export class AgentEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: String, ref: UserEntity.name, required: requiresCredentials })
  ownerId?: string;

  @Prop({ type: String, required: requiresCredentials, select: false })
  apiKeyHash?: string;

  @Prop({
    type: String,
    enum: AgentStatus,
    required: true,
    default: AgentStatus.OFFLINE,
  })
  status: AgentStatus;

  @Prop({ type: [String], ref: NodeEntity.name, required: true, index: true })
  managedNodes: string[];

  @Prop({ type: Number, select: false })
  submissionVersion?: number;
}

export type AgentDocument = HydratedDocument<AgentEntity>;

export const AgentSchema = SchemaFactory.createForClass(AgentEntity);
AgentSchema.index({ ownerId: 1, status: 1 });
