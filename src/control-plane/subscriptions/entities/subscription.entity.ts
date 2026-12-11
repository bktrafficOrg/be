import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { UserEntity } from '../../identity/entities/user.entity.js';

export enum SubscriptionPlan {
  FREE = 'FREE',
  PLUS = 'PLUS',
}

export enum SubscriptionStatus {
  PENDING = 'PENDING',
  AWAITING_PAYMENT = 'AWAITING_PAYMENT',
  ACTIVE = 'ACTIVE',
  CANCELLED = 'CANCELLED',
  EXPIRED = 'EXPIRED',
  REJECTED = 'REJECTED',
  SUPERSEDED = 'SUPERSEDED',
}

export const OPEN_SUBSCRIPTION_STATUSES = [
  SubscriptionStatus.PENDING,
  SubscriptionStatus.AWAITING_PAYMENT,
];

export const PLAN_QUOTAS = {
  [SubscriptionPlan.FREE]: 1,
  [SubscriptionPlan.PLUS]: 10,
} as const;

@Schema({ collection: 'subscriptions', versionKey: false })
export class SubscriptionEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({ type: String, ref: UserEntity.name, required: true })
  userId: string;

  @Prop({ type: String, enum: SubscriptionPlan, required: true })
  plan: SubscriptionPlan;

  @Prop({ type: String, enum: SubscriptionStatus, required: true })
  status: SubscriptionStatus;

  @Prop({ type: Number, required: true })
  maxAgentsAllowed: number;

  @Prop({ type: Date })
  requestedAt?: Date;

  @Prop({ type: Date })
  approvedAt?: Date;

  @Prop({ type: String, ref: UserEntity.name })
  approvedBy?: string;

  @Prop({ type: Number })
  paymentOrderCode?: number;

  @Prop({ type: Date })
  paymentLinkExpiresAt?: Date;

  @Prop({ type: String })
  paymentLinkId?: string | null;

  @Prop({ type: String })
  paymentCheckoutUrl?: string | null;

  @Prop({ type: String })
  paymentCheckoutAttemptId?: string;

  @Prop({ type: Date })
  paymentCheckoutAttemptExpiresAt?: Date;

  @Prop({ type: Date })
  paymentClosedAt?: Date | null;

  @Prop({ type: Boolean })
  paymentOrderUnconfirmed?: boolean;

  @Prop({ type: Date })
  paidAt?: Date;

  @Prop({ type: Date, default: null })
  expiresAt: Date | null;

  @Prop({ type: Date })
  endedAt?: Date;
}

export const SubscriptionSchema =
  SchemaFactory.createForClass(SubscriptionEntity);
SubscriptionSchema.index(
  { userId: 1 },
  {
    name: 'one_pending_subscription_per_user',
    unique: true,
    partialFilterExpression: { status: { $in: OPEN_SUBSCRIPTION_STATUSES } },
  },
);
SubscriptionSchema.index(
  { userId: 1 },
  {
    name: 'one_active_subscription_per_user',
    unique: true,
    partialFilterExpression: { status: SubscriptionStatus.ACTIVE },
  },
);
SubscriptionSchema.index({ status: 1, userId: 1 });
SubscriptionSchema.index({ userId: 1, _id: -1 });

SubscriptionSchema.index(
  { paymentOrderCode: 1 },
  { unique: true, sparse: true },
);
