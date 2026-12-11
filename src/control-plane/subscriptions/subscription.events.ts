import type { SubscriptionPlan } from './entities/subscription.entity.js';

export const SUBSCRIPTION_ACTIVATED = 'subscription.activated';

export interface SubscriptionNotification {
  userId: string;
  email: string;
  plan: SubscriptionPlan;
  maxAgentsAllowed: number;
}
