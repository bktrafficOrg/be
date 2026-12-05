import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { MailModule } from './mail.module.js';
import { SubscriptionEmailListener } from './subscription-email.listener.js';

@Module({
  imports: [IdentityModule, MailModule],
  providers: [SubscriptionEmailListener],
})
export class NotificationsModule {}
