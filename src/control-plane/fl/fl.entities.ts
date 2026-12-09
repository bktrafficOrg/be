import { DEFAULT_SCHEMA_VERSION } from '../../common/schema-version.js';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Schema as MongooseSchema, type Types } from 'mongoose';
import {
  AccessPolicy,
  QualityGateMode,
  admissionModes,
  type AdmissionMode,
  type FlConfig,
  type FlConfigSnapshot,
} from './fl-config.js';

const flConfigStorageSchema = new MongooseSchema<FlConfig>(
  {
    round: {
      min_clients: { type: Number, required: true },
      max_clients: { type: Number, required: true },
      round_timeout_sec: { type: Number, required: true },
      schedule_cron: { type: String, required: true },
      schedule_timezone: { type: String, required: true },
    },
    local_training_cron: String,
    local_training_epochs: Number,
    fedprox: {
      proximal_mu: { type: Number, required: true },
      learning_rate: { type: Number, required: true },
      local_epochs: { type: Number, required: true },
      batch_size: { type: Number, required: true },
    },
    quality_gate: {
      mode: { type: String, enum: QualityGateMode, required: true },
      max_abs_loss: Number,
      max_loss_ratio_vs_baseline: Number,
    },
  },
  { _id: false },
);

@Schema({ collection: 'fl_servers', versionKey: false })
export class FlServerEntity {
  @Prop({ type: String, default: DEFAULT_SCHEMA_VERSION })
  schemaVersion?: string;

  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: String, required: true })
  name: string;

  @Prop({ type: String, trim: true, default: null })
  grpcAddr?: string | null;

  @Prop({ type: String, enum: AccessPolicy, default: AccessPolicy.ACCEPT_ALL })
  accessPolicy?: AccessPolicy;

  @Prop({ type: [String], default: [] })
  whitelistedAgentIds?: string[];

  @Prop({ type: Date, default: Date.now })
  updatedAt?: Date;

  @Prop({ type: String, required: true, select: false })
  apiKeyHash: string;

  @Prop({ type: Boolean, required: true, default: false })
  training_enabled: boolean;
  @Prop({ type: String, enum: admissionModes, default: 'ACCEPT_ALL' })
  admissionMode?: AdmissionMode;
  @Prop({ type: [String], default: [] })
  grantedAgentIds?: string[];

  @Prop({
    type: Number,
    required: true,
    default: 1,
    min: 1,
    validate: Number.isSafeInteger,
  })
  configVersion: number;

  @Prop({
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  })
  appliedConfigVersion: number;

  @Prop({ type: Date, default: null })
  lastHeartbeat: Date | null;

  @Prop({ type: String, default: null })
  currentRoundStatus: string | null;

  @Prop({ type: String, default: null })
  currentRoundId: string | null;

  @Prop({ type: String, default: null })
  currentModelVersion: string | null;

  @Prop({ type: Number, default: 0 })
  validClientsCount: number;

  @Prop({ type: flConfigStorageSchema, required: true })
  config: FlConfig;
}

export const FlServerSchema = SchemaFactory.createForClass(FlServerEntity);

@Schema({ collection: 'fl_round_history', versionKey: false })
export class FlRoundHistoryEntity {
  declare _id: Types.ObjectId;

  @Prop({ type: String, required: true, immutable: true })
  serverId: string;

  @Prop({ type: Date, required: true, immutable: true })
  timestamp: Date;

  @Prop({ type: String, default: null, immutable: true })
  roundId: string | null;

  @Prop({ type: String, required: true, immutable: true })
  roundStatus: string;

  @Prop({ type: Number, required: true, immutable: true })
  appliedConfigVersion: number;

  @Prop({ type: Number, required: true, immutable: true })
  validClientsCount: number;

  @Prop({ type: String, required: true, immutable: true })
  modelVersion: string;
}

export const FlRoundHistorySchema =
  SchemaFactory.createForClass(FlRoundHistoryEntity);
FlRoundHistorySchema.index({ serverId: 1, timestamp: -1, _id: -1 });

@Schema({ collection: 'fl_config_audit_logs', versionKey: false })
export class FlConfigAuditEntity {
  declare _id: Types.ObjectId;

  @Prop({ type: String, required: true, immutable: true })
  serverId: string;

  @Prop({ type: String, required: true, immutable: true })
  changedBy: string;

  @Prop({ type: Date, required: true, immutable: true })
  timestamp: Date;

  @Prop({ type: MongooseSchema.Types.Mixed, required: true, immutable: true })
  oldValues: FlConfigSnapshot;

  @Prop({ type: MongooseSchema.Types.Mixed, required: true, immutable: true })
  newValues: FlConfigSnapshot;
}

export const FlConfigAuditSchema =
  SchemaFactory.createForClass(FlConfigAuditEntity);
FlConfigAuditSchema.index({ serverId: 1, timestamp: -1, _id: -1 });
