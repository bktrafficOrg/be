import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { UserEntity } from './user.entity.js';

@Schema({ collection: 'refresh_sessions', versionKey: false })
export class RefreshSessionEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: String, ref: UserEntity.name, required: true, immutable: true })
  userId: string;

  @Prop({ type: Number, required: true, immutable: true })
  authVersion: number;

  @Prop({ type: String, required: true, unique: true })
  tokenDigest: string;

  @Prop({ type: String, index: { sparse: true } })
  legacyTokenDigest?: string;

  @Prop({ type: Date, required: true, expires: 0, immutable: true })
  expiresAt: Date;
}

export const RefreshSessionSchema =
  SchemaFactory.createForClass(RefreshSessionEntity);
