import { IsEnum, IsOptional, IsUUID } from 'class-validator';
import { SubscriptionPlan } from '../entities/subscription.entity.js';

export class SubscriptionRequestDto {
  @IsEnum(SubscriptionPlan)
  plan: SubscriptionPlan;
}

export class SubscriptionHistoryQueryDto {
  @IsOptional()
  @IsUUID('4')
  before?: string;
}
