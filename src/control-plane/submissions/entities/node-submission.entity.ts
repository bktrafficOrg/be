import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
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

  @Prop({ type: Number, required: true, min: 0 })
  predictedSpeed: number;

  @Prop({ type: Number, required: true, min: 0, max: 1 })
  confidence: number;

  @Prop({ type: Date, required: true })
  timestamp: Date;

  @Prop({ type: Date, required: true, default: Date.now })
  createdAt: Date;
}

export const NodeSubmissionSchema =
  SchemaFactory.createForClass(NodeSubmissionEntity);
NodeSubmissionSchema.index({ timestamp: 1 });
