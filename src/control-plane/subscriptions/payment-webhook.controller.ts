import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
} from '@nestjs/common';
import { SubscriptionsService } from './subscriptions.service.js';

@Controller('payments/payos')
export class PaymentWebhookController {
  constructor(
    @Inject(SubscriptionsService)
    private readonly subscriptions: SubscriptionsService,
  ) {}

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async webhook(@Body() body: unknown) {
    await this.subscriptions.paymentWebhook(body);
    return { received: true };
  }
}
