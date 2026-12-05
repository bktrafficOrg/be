import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

export enum UserRole {
  ADMIN = 'ADMIN',
  COLLABORATOR = 'COLLABORATOR',
}

export enum UserStatus {
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
}

@Schema({ collection: 'users', versionKey: false })
export class UserEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({
    type: String,
    required: true,
    trim: true,
    lowercase: true,
    unique: true,
  })
  email: string;

  @Prop({ type: String })
  displayName?: string;

  @Prop({ type: String, select: false })
  passwordResetDigest?: string;

  @Prop({ type: Date, select: false })
  passwordResetExpiresAt?: Date;

  @Prop({ type: String, select: false })
  passwordHash?: string;

  @Prop({ type: String, unique: true, sparse: true, select: false })
  googleSubject?: string;

  @Prop({ type: String, enum: UserRole, required: true })
  role: UserRole;

  @Prop({
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  })
  maxAgentsAllowed: number;

  // Retained for the migration of pending Free Tier requests.
  @Prop({ type: Date })
  freeTierRequestedAt?: Date;

  @Prop({
    type: String,
    enum: UserStatus,
    required: true,
    default: UserStatus.ACTIVE,
  })
  status: UserStatus;

  @Prop({ type: Number, required: true, default: 0 })
  authVersion: number;
}

export const UserSchema = SchemaFactory.createForClass(UserEntity);

UserSchema.index({ passwordResetDigest: 1 }, { unique: true, sparse: true });
