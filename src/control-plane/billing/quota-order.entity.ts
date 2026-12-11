import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { UserEntity } from '../identity/entities/user.entity.js';

export const MAX_ORDER_QUANTITY = 50;

export enum QuotaOrderStatus {
  PENDING_PAYMENT = 'PENDING_PAYMENT',
  PAID = 'PAID',
  CANCELLED = 'CANCELLED',
  EXPIRED = 'EXPIRED',
}

@Schema({ collection: 'quota_orders', timestamps: true, versionKey: false })
export class QuotaOrderEntity {
  @Prop({ type: String, required: true })
  _id: string;

  @Prop({
    type: Number,
    required: true,
    min: 1,
    unique: true,
    validate: Number.isSafeInteger,
  })
  orderCode: number;

  @Prop({ type: String, required: true, ref: UserEntity.name })
  userId: string;

  @Prop({
    type: Number,
    required: true,
    min: 1,
    max: MAX_ORDER_QUANTITY,
    validate: Number.isSafeInteger,
  })
  quantity: number;

  @Prop({ type: Number, required: true, min: 1 })
  unitPrice: number;

  @Prop({
    type: Number,
    required: true,
    min: 1,
    validate: Number.isSafeInteger,
  })
  totalAmount: number;

  @Prop({ type: String, required: true, enum: QuotaOrderStatus })
  status: QuotaOrderStatus;

  @Prop({ type: String })
  checkoutUrl?: string;

  @Prop({ type: String })
  paymentLinkId?: string;

  @Prop({ type: Date, required: true })
  expiresAt: Date;

  @Prop({ type: Date })
  paidAt?: Date;

  createdAt: Date;
  updatedAt: Date;
}

export const QuotaOrderSchema = SchemaFactory.createForClass(QuotaOrderEntity);
