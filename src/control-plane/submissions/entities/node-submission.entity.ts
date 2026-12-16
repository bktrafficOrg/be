import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { trafficModelSchema, type TrafficModelId } from '../../../common/traffic-model.js';
import { AgentEntity } from '../../agents/entities/agent.entity.js';
import { NodeEntity } from '../../../topology/entities/node.entity.js';

@Schema({ collection: 'node_submissions', versionKey: false })
export class NodeSubmissionEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: String, ref: AgentEntity.name, required: true })
  agentId: string;

  @Prop({ type: String, ref: NodeEntity.name, required: true })
  nodeId: string;

  @Prop({ type: Number, required: true, min: 0, max: 1.5 })
  speedRatio: number;

  @Prop({ type: Number, required: true, min: 0, max: 1 })
  confidence: number;

  @Prop({ type: Date, required: true })
  timestamp: Date;

  @Prop({ type: Date, required: true })
  rawTimestamp: Date;

  @Prop({ type: Date, required: true })
  generatedAt: Date;

  @Prop({ type: String, required: true })
  modelVersion: string;

  @Prop({ type: String, enum: trafficModelSchema.options })
  modelId?: TrafficModelId;

  @Prop({ type: Date })
  originAt?: Date;

  @Prop({ type: Number, required: true, min: 1 })
  freeFlowVersion: number;

  @Prop({ type: Number, required: true })
  horizonMinutes: number;

  @Prop({ type: Date, required: true, default: Date.now })
  createdAt: Date;
}

export const NodeSubmissionSchema =
  SchemaFactory.createForClass(NodeSubmissionEntity);
export const submissionIdentityIndex = {
  agentId: 1,
  nodeId: 1,
  timestamp: 1,
  generatedAt: 1,
} as const;
export const submissionIdentityOptions = {
  unique: true,
  // Quarantined historical rows have no speedRatio.
  partialFilterExpression: { speedRatio: { $gte: 0 } },
};
NodeSubmissionSchema.index(submissionIdentityIndex, submissionIdentityOptions);
export const submissionForecastIndex = {
  nodeId: 1,
  timestamp: 1,
  agentId: 1,
  generatedAt: -1,
} as const;
NodeSubmissionSchema.index(submissionForecastIndex);
