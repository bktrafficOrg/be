import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

@Schema({ collection: 'node_observations', versionKey: false })
export class NodeObservationEntity {
  @Prop({ type: String, required: true })
  agentId: string;

  @Prop({ type: String, required: true })
  nodeId: string;

  @Prop({ type: Number, required: true, min: 0 })
  observedSpeed: number;

  @Prop({ type: Date, required: true })
  bucketStart: Date;

  @Prop({ type: Date, required: true })
  validUntil: Date;
}

export const NodeObservationSchema = SchemaFactory.createForClass(
  NodeObservationEntity,
);
NodeObservationSchema.index(
  { nodeId: 1, bucketStart: -1, validUntil: 1, agentId: 1 },
  { unique: true },
);
NodeObservationSchema.index({ validUntil: 1 }, { expireAfterSeconds: 86_400 });
