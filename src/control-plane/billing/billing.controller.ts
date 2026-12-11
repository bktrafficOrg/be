import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import {
  HumanAuthGuard,
  type HumanRequest,
  Roles,
} from '../identity/guards/human-auth.guard.js';
import { BillingService } from './billing.service.js';
import { MAX_ORDER_QUANTITY } from './quota-order.entity.js';

const orderCodeSchema = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.int().positive());
const purchaseSchema = z.strictObject({
  quantity: z.int().min(1).max(MAX_ORDER_QUANTITY),
});

@Controller('billing')
@UseGuards(HumanAuthGuard)
@Roles('USER')
@UsePipes(StandardSchemaValidationPipe)
export class BillingController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
  ) {}

  @Get('quota')
  @Header('Cache-Control', 'no-store')
  quota(
    @Req() request: HumanRequest,
    @Query('before', { schema: orderCodeSchema.optional() }) before?: number,
  ) {
    return this.billing.quota(request.user, before);
  }

  @Post('orders')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  create(
    @Req() request: HumanRequest,
    @Body({ schema: purchaseSchema }) body: { quantity: number },
  ) {
    return this.billing.createOrder(request.user, body.quantity);
  }

  @Post('orders/:orderCode/sync')
  @HttpCode(HttpStatus.OK)
  sync(
    @Req() request: HumanRequest,
    @Param('orderCode', { schema: orderCodeSchema }) orderCode: number,
  ) {
    return this.billing.sync(request.user, orderCode);
  }

  @Post('orders/:orderCode/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @Req() request: HumanRequest,
    @Param('orderCode', { schema: orderCodeSchema }) orderCode: number,
  ) {
    return this.billing.cancel(request.user, orderCode);
  }
}

@Controller('billing/webhook')
export class PaymentWebhookController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
  ) {}

  @Post('payos')
  @HttpCode(HttpStatus.OK)
  async webhook(@Body() body: unknown) {
    await this.billing.webhook(body);
    return { received: true };
  }
}
