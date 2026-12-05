import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { SubscriptionEmailListener } from './subscription-email.listener.js';

@Module({ imports: [IdentityModule], providers: [SubscriptionEmailListener] })
export class NotificationsModule {}
