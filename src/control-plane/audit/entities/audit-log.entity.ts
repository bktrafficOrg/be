import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Schema as MongooseSchema } from 'mongoose';

export enum ActorType {
  HUMAN = 'HUMAN',
  MACHINE = 'MACHINE',
}

@Schema({ collection: 'audit_logs', versionKey: false })
export class AuditLogEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: String, immutable: true, required: true })
  actorId: string;

  @Prop({ type: String, immutable: true, enum: ActorType, required: true })
  actorType: ActorType;

  @Prop({ type: String, immutable: true, required: true })
  action: string;

  @Prop({ type: String, immutable: true })
  targetId?: string;

  @Prop({ type: MongooseSchema.Types.Mixed, immutable: true, default: {} })
  metadata: Record<string, unknown>;

  @Prop({ type: Date, immutable: true, required: true, default: Date.now })
  createdAt: Date;
}

export const AuditLogSchema = SchemaFactory.createForClass(AuditLogEntity);
