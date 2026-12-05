import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Schema as MongooseSchema, type HydratedDocument } from 'mongoose';
import { UserEntity } from '../../identity/entities/user.entity.js';
import { NodeEntity } from '../../../topology/entities/node.entity.js';

export enum AgentStatus {
  ONLINE = 'ONLINE',
  OFFLINE = 'OFFLINE',
  PAUSED = 'PAUSED',
  REVOKED = 'REVOKED',
}

export const activeAgentStatuses = [AgentStatus.ONLINE, AgentStatus.OFFLINE];

export const quotaAgentStatuses = [...activeAgentStatuses, AgentStatus.PAUSED];

function requiresCredentials(this: AgentEntity) {
  return this.status !== AgentStatus.REVOKED;
}

const agentConnectionSchema = new MongooseSchema<{
  source: string;
  target: string;
}>(
  {
    source: { type: String, required: true },
    target: { type: String, required: true },
  },
  { _id: false },
);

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

  @Prop({ type: String })
  name?: string;

  @Prop({ type: String })
  description?: string;

  @Prop({ type: [agentConnectionSchema], default: undefined })
  connections?: { source: string; target: string }[];

  @Prop({ type: Number, select: false })
  submissionVersion?: number;

  @Prop({ type: Date })
  monitoringSince?: Date;

  @Prop({ type: MongooseSchema.Types.Mixed })
  lastSubmissions?: Record<string, Date>;

  @Prop({ type: MongooseSchema.Types.Mixed })
  nodeMonitoringSince?: Record<string, Date>;

  declare createdAt?: Date;
}

export type AgentDocument = HydratedDocument<AgentEntity>;

export const AgentSchema = SchemaFactory.createForClass(AgentEntity);
AgentSchema.index({ ownerId: 1, status: 1 });
