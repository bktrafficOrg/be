import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

export enum UserRole {
  ADMIN = 'ADMIN',
  USER = 'USER',
}

// Read old documents during rolling upgrades. All new writes use USER.
export const LEGACY_USER_ROLE = 'COLLABORATOR';
export const storedUserRoles = [UserRole.USER, LEGACY_USER_ROLE] as const;

export function normalizeUserRole(role: UserRole | typeof LEGACY_USER_ROLE) {
  return role === LEGACY_USER_ROLE ? UserRole.USER : role;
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

  @Prop({ type: Number, select: false })
  passwordResetAttempts?: number;

  @Prop({ type: Date, select: false })
  passwordResetRetryAt?: Date;

  @Prop({ type: String, select: false })
  passwordHash?: string;

  @Prop({ type: String, unique: true, sparse: true, select: false })
  googleSubject?: string;

  @Prop({ type: String, enum: UserRole, required: true })
  role: UserRole | typeof LEGACY_USER_ROLE;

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
