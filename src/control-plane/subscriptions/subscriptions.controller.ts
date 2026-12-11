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
import { AfterCursorDto } from '../../common/after-cursor.dto.js';
import { validateDto } from '../../common/validate-dto.pipe.js';
import { UserRole } from '../identity/entities/user.entity.js';
import {
  HumanAuthGuard,
  Roles,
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

  @Get('subscription-requests')
  @Roles(UserRole.ADMIN)
  listPending(
    @Query(validateDto(AfterCursorDto))
    { after }: AfterCursorDto,
  ) {
    return this.subscriptions.listPending(after);
  }

  @Post('subscription-requests/:subscriptionId/approve')
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('subscriptionId', new ParseUUIDPipe({ version: '4' }))
    subscriptionId: string,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.approve(request.user, { subscriptionId });
  }

  @Post('subscription-requests/:subscriptionId/reject')
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('subscriptionId', new ParseUUIDPipe({ version: '4' }))
    subscriptionId: string,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.reject(request.user, subscriptionId);
  }

  @Post('me/enroll-free-tier')
  @HttpCode(HttpStatus.ACCEPTED)
  requestFreeTier(@Req() request: HumanRequest) {
    return this.subscriptions.request(request.user, SubscriptionPlan.FREE);
  }

  @Get('free-tier-requests')
  @Roles(UserRole.ADMIN)
  async listFreeTier(
    @Query(validateDto(AfterCursorDto))
    { after }: AfterCursorDto,
  ) {
    const { requests, nextCursor } = await this.subscriptions.listPending(
      after,
      SubscriptionPlan.FREE,
    );
    return {
      requests: requests.map(({ userId, email, requestedAt }) => ({
        userId,
        email,
        requestedAt,
      })),
      nextCursor,
    };
  }

  @Post(':userId/approve-free-tier')
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  approveFreeTier(
    @Param('userId', new ParseUUIDPipe({ version: '4' }))
    freeTierUserId: string,
    @Req() request: HumanRequest,
  ) {
    return this.subscriptions.approve(request.user, { freeTierUserId });
  }
}
