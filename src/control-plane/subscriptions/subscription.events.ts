import type { SubscriptionPlan } from './entities/subscription.entity.js';

export const SUBSCRIPTION_REQUESTED = 'subscription.requested';
export const SUBSCRIPTION_APPROVED = 'subscription.approved';

export interface SubscriptionNotification {
  subscriptionId: string;
  userId: string;
  email: string;
  plan: SubscriptionPlan;
  maxAgentsAllowed: number;
}
