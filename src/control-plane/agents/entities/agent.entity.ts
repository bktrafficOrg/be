import { lstmBucketMs, lstmModelId, trafficModelSchema, type TrafficModelId } from '../../../common/traffic-model.js';
import { Prop, raw, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Schema as MongooseSchema, type HydratedDocument } from 'mongoose';
import { UserEntity } from '../../identity/entities/user.entity.js';
import { NodeEntity } from '../../../topology/entities/node.entity.js';
import type { StoredAgentTopology } from '../agent-topology.js';

import type { LocalTrainingMetrics, TrainingMetrics } from '../training-metrics.js';

import { DEFAULT_SCHEMA_VERSION } from '../../../common/schema-version.js';

export const DEFAULT_LOCAL_TRAINING_EPOCHS = 5;
export const DEFAULT_LOCAL_TRAINING_CRON = '0 3 * * *';

export function defaultLocalTrainingBuckets(modelId?: TrafficModelId) {
  const bucketMs = modelId === lstmModelId ? lstmBucketMs : 15 * 60_000;
  return {
    enforceMinBuckets: true,
    minTrainingBuckets: (20 * 60 * 60_000) / bucketMs,
  };
}

export const flModes = ['PUBLIC', 'PRIVATE'] as const;
export type FlMode = (typeof flModes)[number];

export enum AgentStatus {
  DRAFT = 'DRAFT',
  ONLINE = 'ONLINE',
  OFFLINE = 'OFFLINE',
  PAUSED = 'PAUSED',
  REVOKED = 'REVOKED',
}

export const activeAgentStatuses = [AgentStatus.ONLINE, AgentStatus.OFFLINE];

export const quotaAgentStatuses = [
  ...activeAgentStatuses,
  AgentStatus.PAUSED,
  AgentStatus.DRAFT,
];

function requiresOwner(this: AgentEntity) {
  return this.status !== AgentStatus.REVOKED;
}

function requiresCredentials(this: AgentEntity) {
  return requiresOwner.call(this) && this.status !== AgentStatus.DRAFT;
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

export interface AgentNodeAlias {
  id: string;
  nodeId: string;
  name: string;
  matched?: boolean;
  coordinates?: [number, number][];
}

const agentNodeAliasSchema = new MongooseSchema<AgentNodeAlias>(
  {
    id: { type: String, required: true },
    nodeId: { type: String, required: true },
    name: { type: String, required: true },
    matched: { type: Boolean },
    coordinates: { type: [[Number]], default: undefined },
  },
  { _id: false },
);

@Schema({ collection: 'agents', timestamps: true, versionKey: false })
export class AgentEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: String, ref: UserEntity.name, required: requiresOwner })
  ownerId?: string;

  @Prop({ type: String, required: requiresCredentials, select: false })
  apiKeyHash?: string;

  @Prop({ type: Boolean, default: false, select: false })
  flTrainingAllowed?: boolean;

  @Prop({ type: String, enum: flModes, default: 'PUBLIC' })
  flMode?: FlMode;

  @Prop({ type: Boolean })
  shareNodeData?: boolean;

  @Prop({ type: String, enum: trafficModelSchema.options })
  modelId?: TrafficModelId;

  @Prop({
    type: Number,
    default: DEFAULT_LOCAL_TRAINING_EPOCHS,
    min: 1,
    validate: Number.isSafeInteger,
  })
  localTrainingEpochs?: number;

  @Prop({ type: String, default: DEFAULT_LOCAL_TRAINING_CRON })
  localTrainingCron?: string;

  @Prop({ type: Boolean, default: true })
  autoLocalTrainEnabled?: boolean;

  @Prop(raw({
    enforceMinBuckets: { type: Boolean, default: true },
    minTrainingBuckets: {
      type: Number, min: 1, max: 10000, validate: Number.isInteger,
    },
  }))
  localTraining?: Partial<ReturnType<typeof defaultLocalTrainingBuckets>>;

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

  @Prop({ type: [agentNodeAliasSchema], default: undefined })
  nodeAliases?: AgentNodeAlias[];

  @Prop({ type: MongooseSchema.Types.Mixed })
  topology?: StoredAgentTopology;

  @Prop({ type: MongooseSchema.Types.Mixed, select: false })
  draftCoverage?: Record<string, string[]>;

  @Prop({ type: MongooseSchema.Types.Mixed, select: false })
  draftFreeFlowSpeeds?: Record<string, number>;

  @Prop({ type: Number, select: false })
  submissionVersion?: number;

  @Prop({ type: Date })
  monitoringSince?: Date;

  @Prop({ type: Date })
  controlPlaneConnectedAt?: Date;

  @Prop({ type: Date })
  lastSeenAt?: Date;

  @Prop({ type: String, default: DEFAULT_SCHEMA_VERSION })
  schemaVersion?: string;

  @Prop({ type: MongooseSchema.Types.Mixed })
  lastSubmissions?: Record<string, Date>;

  @Prop({ type: MongooseSchema.Types.Mixed })
  nodeMonitoringSince?: Record<string, Date>;

  @Prop({ type: MongooseSchema.Types.Mixed })
  latestTrainingMetrics?: TrainingMetrics;

  @Prop({ type: [MongooseSchema.Types.Mixed], default: undefined })
  localTrainingHistory?: LocalTrainingMetrics[];

  declare createdAt?: Date;
}

export type AgentDocument = HydratedDocument<AgentEntity>;

export const AgentSchema = SchemaFactory.createForClass(AgentEntity);
AgentSchema.index({ ownerId: 1, status: 1 });
