import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { validateDto } from '../../common/validate-dto.pipe.js';
import {
  HumanAuthGuard,
  type HumanRequest,
} from '../identity/guards/human-auth.guard.js';
import {
  SubscriptionHistoryQueryDto,
  SubscriptionRequestDto,
} from './dto/subscriptions.dto.js';
import { SubscriptionPlan } from './entities/subscription.entity.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { CheckoutIdempotencyInterceptor } from './checkout-idempotency.interceptor.js';

@Controller('users')
@UseGuards(HumanAuthGuard)
export class SubscriptionsController {
  constructor(
    @Inject(SubscriptionsService)
    private readonly subscriptions: SubscriptionsService,
  ) {}

  @Get('subscription-plans')
  plans() {
    return this.subscriptions.plans();
  }

  @Post('me/subscriptions/:subscriptionId/checkout')
  @UseInterceptors(CheckoutIdempotencyInterceptor)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  checkout(
    @Param('subscriptionId') subscriptionId: string,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.checkout(request.user, subscriptionId);
  }

  @Post('me/subscriptions/:subscriptionId/payment/sync')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  syncPayment(
    @Param('subscriptionId', new ParseUUIDPipe({ version: '4' }))
    subscriptionId: string,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.syncPayment(request.user, subscriptionId);
  }

  @Post('me/subscriptions')
  @HttpCode(HttpStatus.ACCEPTED)
  requestSubscription(
    @Body(validateDto(SubscriptionRequestDto)) { plan }: SubscriptionRequestDto,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.request(request.user, plan);
  }

  @Get('me/subscriptions/current')
  @Header('Cache-Control', 'no-store')
  current(@Req() request: HumanRequest) {
    return this.subscriptions.current(request.user);
  }

  @Get('me/subscriptions')
  history(
    @Query(validateDto(SubscriptionHistoryQueryDto))
    { before }: SubscriptionHistoryQueryDto,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.history(request.user, before);
  }

  @Delete('me/subscriptions/:subscriptionId')
  cancel(
    @Param('subscriptionId', new ParseUUIDPipe({ version: '4' }))
    subscriptionId: string,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.cancel(request.user, subscriptionId);
  }

  @Post('me/enroll-free-tier')
  @HttpCode(HttpStatus.ACCEPTED)
  requestFreeTier(@Req() request: HumanRequest) {
    return this.subscriptions.request(request.user, SubscriptionPlan.FREE);
  }
}
