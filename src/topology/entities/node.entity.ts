import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

@Schema({ collection: 'nodes', versionKey: false })
export class NodeEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({
    type: [[Number]],
    default: undefined,
    validate: (points: [number, number][]) =>
      points.length >= 2 &&
      points.every(
        ([lat, lng, ...rest]) =>
          rest.length === 0 && Math.abs(lat) <= 90 && Math.abs(lng) <= 180,
      ),
  })
  coordinates?: [number, number][];

  @Prop({ type: [String], required: true, default: undefined, index: true })
  h3Cells: string[];

  @Prop({ type: Number, min: Number.MIN_VALUE })
  freeFlowSpeed?: number;

  @Prop({ type: Number, default: 1, min: 1 })
  freeFlowVersion?: number;

  @Prop({ type: Boolean })
  freeFlowNeedsReview?: boolean;

  @Prop({ type: Number, min: Number.MIN_VALUE })
  speedLimit?: number;

  @Prop({ type: String })
  roadClass?: string;

  @Prop({ type: Number, min: Number.MIN_VALUE })
  lengthM?: number;
}

export const NodeSchema = SchemaFactory.createForClass(NodeEntity);
