import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ServiceUnavailableException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import type { ClientSession } from 'mongoose';
import { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import type { HumanPrincipal } from '../identity/guards/human-auth.guard.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import {
  USER_DELETED,
  type UserDeleted,
  UsersService,
} from '../identity/users.service.js';
import {
  PLAN_QUOTAS,
  type SubscriptionEntity,
  SubscriptionPlan,
  SubscriptionStatus,
} from './entities/subscription.entity.js';
import {
  SUBSCRIPTION_APPROVED,
  SUBSCRIPTION_REQUESTED,
} from './subscription.events.js';
import { PayosClient, PLUS_PRICE_VND } from './payos.client.js';
import {
  CHECKOUT_IN_PROGRESS,
  CHECKOUT_LOCK_SECONDS,
} from './checkout.constants.js';
import { SubscriptionsRepository } from './subscriptions.repository.js';

const PAGE_SIZE = 50;

@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);

  constructor(
    @Inject(RegistrationRepository)
    private readonly graph: RegistrationRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(SubscriptionsRepository)
    private readonly subscriptions: SubscriptionsRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EventEmitter2) private readonly events: EventEmitter2,
    @Inject(PayosClient) private readonly payos: PayosClient,
  ) {}

  plans() {
    return {
      plans: Object.values(SubscriptionPlan).map((plan) => ({
        plan,
        maxAgentsAllowed: PLAN_QUOTAS[plan],
        requiresApproval: true,
        payment:
          plan === SubscriptionPlan.PLUS && this.payos.enabled
            ? {
                provider: 'payOS',
                amount: PLUS_PRICE_VND,
                currency: 'VND',
                recurring: false,
              }
            : null,
      })),
    };
  }

  async request(actor: HumanPrincipal, plan: SubscriptionPlan) {
    const subscriptionId = randomUUID();
    const maxAgentsAllowed = PLAN_QUOTAS[plan];
    const result = await this.graph.mutateGraph(async (session) => {
      const user = await this.requireActiveUser(actor, session);
      const active = await this.subscriptions.findForUser(
        user._id,
        SubscriptionStatus.ACTIVE,
        session,
      );
      if (
        plan === SubscriptionPlan.FREE &&
        active?.plan === SubscriptionPlan.FREE
      ) {
        return { user, active };
      }
      if (user.maxAgentsAllowed > 0 && (!active || active.plan === plan)) {
        throw new BadRequestException(
          'User is already enrolled or has a higher tier',
        );
      }
      if (
        await this.subscriptions.findForUser(
          user._id,
          SubscriptionStatus.PENDING,
          session,
        )
      ) {
        throw new ConflictException(
          'A subscription request is already pending',
        );
      }
      await this.subscriptions.create(
        {
          _id: subscriptionId,
          userId: user._id,
          plan,
          maxAgentsAllowed,
          status: SubscriptionStatus.PENDING,
          requestedAt: new Date(),
          ...(plan === SubscriptionPlan.PLUS && {
            paymentOrderCode:
              await this.subscriptions.allocatePaymentOrderCode(session),
          }),
        },
        session,
      );
      await this.audit.append(
        {
          actorId: user._id,
          actorType: ActorType.HUMAN,
          targetId: user._id,
          action:
            plan === SubscriptionPlan.FREE
              ? 'FREE_TIER_REQUESTED'
              : 'SUBSCRIPTION_REQUESTED',
          metadata: { subscriptionId, plan },
        },
        session,
      );
      return { user, active: null };
    });

    const { user, active } = result;
    if (active) {
      return {
        message: 'Free plan is active',
        subscriptionId: active._id,
        plan: active.plan,
        status: active.status,
        maxAgentsAllowed: user.maxAgentsAllowed,
      };
    }
    this.events.emit(SUBSCRIPTION_REQUESTED, {
      subscriptionId,
      userId: user._id,
      email: user.email,
      plan,
      maxAgentsAllowed,
    });
    return {
      message: 'Subscription request is pending admin approval',
      subscriptionId,
      plan,
      status: SubscriptionStatus.PENDING,
      maxAgentsAllowed: user.maxAgentsAllowed,
    };
  }

  async approve(
    actor: HumanPrincipal,
    target: { subscriptionId: string } | { freeTierUserId: string },
  ) {
    const result = await this.graph.mutateGraph(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      const pending =
        'subscriptionId' in target
          ? await this.subscriptions.findById(target.subscriptionId, session)
          : await this.subscriptions.findForUser(
              target.freeTierUserId,
              SubscriptionStatus.PENDING,
              session,
              SubscriptionPlan.FREE,
            );
      if (pending?.status !== SubscriptionStatus.PENDING) {
        throw new NotFoundException('No pending subscription request');
      }
      const user = await this.identities.findActiveUser(
        pending.userId,
        session,
      );
      if (!user)
        throw new NotFoundException(
          'No pending subscription request for an active user',
        );

      const active = await this.subscriptions.findForUser(
        user._id,
        SubscriptionStatus.ACTIVE,
        session,
      );
      if (
        user.maxAgentsAllowed > 0 &&
        (!active || active.plan === pending.plan)
      ) {
        throw new ConflictException(
          'The current quota cannot be replaced by this request',
        );
      }
      if (
        pending.plan === SubscriptionPlan.PLUS &&
        (this.payos.enabled || pending.approvedAt)
      ) {
        if (!pending.approvedAt) {
          await this.subscriptions.updatePayment(
            pending._id,
            {
              approvedBy: actor.userId,
              approvedAt: new Date(),
            },
            session,
          );
          await this.audit.append(
            {
              actorId: actor.userId,
              actorType: ActorType.HUMAN,
              action: 'SUBSCRIPTION_CHECKOUT_APPROVED',
              targetId: user._id,
              metadata: { subscriptionId: pending._id },
            },
            session,
          );
        }
        return {
          status: SubscriptionStatus.PENDING as const,
          subscriptionId: pending._id,
          userId: user._id,
          plan: pending.plan,
          maxAgentsAllowed: user.maxAgentsAllowed,
          paymentRequired: true,
          amount: PLUS_PRICE_VND,
          currency: 'VND',
        };
      }

      await this.activate(
        pending,
        active,
        user.maxAgentsAllowed,
        actor.userId,
        session,
      );
      return {
        subscriptionId: pending._id,
        userId: user._id,
        email: user.email,
        plan: pending.plan,
        maxAgentsAllowed: pending.maxAgentsAllowed,
        status: SubscriptionStatus.ACTIVE as const,
      };
    });

    if (result.status === SubscriptionStatus.PENDING) return result;
    this.events.emit(SUBSCRIPTION_APPROVED, result);
    const { email: _email, ...response } = result;
    return { message: 'Subscription activated', ...response };
  }

  private async activate(
    pending: SubscriptionEntity,
    active: SubscriptionEntity | null,
    previousQuota: number,
    approvedBy: string,
    session: ClientSession,
    paid = false,
  ) {
    const now = new Date();
    if (active) {
      await this.subscriptions.end(
        active._id,
        SubscriptionStatus.SUPERSEDED,
        now,
        session,
      );
    }
    await this.subscriptions.activate(
      pending._id,
      approvedBy,
      pending.approvedAt ?? now,
      session,
    );
    await this.subscriptions.setQuota(
      pending.userId,
      pending.maxAgentsAllowed,
      session,
    );
    if (pending.maxAgentsAllowed < previousQuota) {
      await this.subscriptions.reconcileAgentQuota(
        pending.userId,
        pending.maxAgentsAllowed,
        session,
      );
    }
    await this.audit.append(
      {
        actorId: approvedBy,
        actorType: ActorType.HUMAN,
        targetId: pending.userId,
        action: paid
          ? 'SUBSCRIPTION_PAYMENT_CONFIRMED'
          : pending.plan === SubscriptionPlan.FREE
            ? 'FREE_TIER_ENROLLED'
            : 'SUBSCRIPTION_APPROVED',
        metadata: {
          subscriptionId: pending._id,
          plan: pending.plan,
          maxAgentsAllowed: pending.maxAgentsAllowed,
          previousSubscriptionId: active?._id,
          ...(paid && {
            orderCode: pending.paymentOrderCode,
            amount: PLUS_PRICE_VND,
            currency: 'VND',
          }),
        },
      },
      session,
    );
  }

  async checkout(actor: HumanPrincipal, subscriptionId: string) {
    if (!this.payos.enabled)
      throw new ServiceUnavailableException('payOS is not configured.');
    const attemptId = randomUUID();
    const order = await this.graph.mutateGraph(async (session) => {
      await this.requireActiveUser(actor, session);
      const subscription = await this.subscriptions.findOwnedForUpdate(
        subscriptionId,
        actor.userId,
        session,
      );
      if (!subscription) throw new NotFoundException('Subscription not found.');
      if (
        subscription.status !== SubscriptionStatus.PENDING ||
        subscription.plan !== SubscriptionPlan.PLUS ||
        !subscription.approvedAt ||
        subscription.paymentClosedAt
      ) {
        throw new ConflictException(
          'The subscription is not awaiting payment.',
        );
      }
      const now = Date.now();
      if (
        subscription.paymentOrderCode &&
        subscription.paymentCheckoutUrl &&
        subscription.paymentLinkExpiresAt &&
        subscription.paymentLinkExpiresAt.getTime() > now
      ) {
        return {
          kind: 'existing' as const,
          code: subscription.paymentOrderCode,
          checkoutUrl: subscription.paymentCheckoutUrl,
        };
      }
      if (
        (subscription.paymentCheckoutAttemptExpiresAt?.getTime() ?? 0) > now
      ) {
        throw new ConflictException(CHECKOUT_IN_PROGRESS);
      }
      // Older requests get a code once on their first checkout.
      const code =
        subscription.paymentOrderCode ??
        (await this.subscriptions.allocatePaymentOrderCode(session));
      const expiresAt =
        subscription.paymentLinkExpiresAt ?? new Date(now + 15 * 60 * 1000);
      await this.subscriptions.updatePayment(
        subscriptionId,
        {
          paymentOrderCode: code,
          paymentLinkExpiresAt: expiresAt,
          paymentCheckoutAttemptId: attemptId,
          paymentCheckoutAttemptExpiresAt: new Date(
            now + CHECKOUT_LOCK_SECONDS * 1000,
          ),
        },
        session,
      );
      return {
        kind: 'attempt' as const,
        code,
        expiresAt,
        startedPreviously: Boolean(subscription.paymentLinkExpiresAt),
        hasPaymentLink: Boolean(subscription.paymentLinkId),
      };
    });

    const payment = {
      subscriptionId,
      orderCode: order.code,
      amount: PLUS_PRICE_VND,
      currency: 'VND' as const,
    };
    if (order.kind === 'existing') {
      return {
        ...payment,
        status: SubscriptionStatus.PENDING,
        paymentStatus: 'PENDING',
        checkoutUrl: order.checkoutUrl,
      };
    }

    try {
      const link = await this.checkoutLink(
        order.code,
        order.expiresAt,
        order.startedPreviously,
        order.hasPaymentLink,
      );
      const result = await this.applyPaymentStatus(order.code, link, attemptId);
      return { ...payment, ...result };
    } finally {
      await this.subscriptions
        .releaseCheckoutAttempt(subscriptionId, attemptId)
        .catch(() => {
          this.logger.warn('Could not release the PostgreSQL checkout lease.');
        });
    }
  }

  private async checkoutLink(
    code: number,
    expiresAt: Date,
    startedPreviously: boolean,
    hasPaymentLink: boolean,
  ) {
    try {
      let link = startedPreviously ? await this.payos.getLink(code) : null;
      if (link || expiresAt.getTime() <= Date.now()) return link;
      if (hasPaymentLink) {
        throw new BadGatewayException(
          'Could not verify the payment with payOS.',
        );
      }

      try {
        const created = await this.payos.createLink(code, expiresAt);
        if (
          !created ||
          created.orderCode !== code ||
          created.amount !== PLUS_PRICE_VND
        ) {
          throw new BadGatewayException('payOS returned a different order.');
        }
      } catch (error) {
        // A timeout may have occurred after payOS created the link.
        link = await this.payos.getLink(code).catch(() => null);
        if (!link) throw error;
        return link;
      }

      link = await this.payos.getLink(code);
      if (!link)
        throw new BadGatewayException(
          'Could not verify the payment with payOS.',
        );
      return link;
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      throw new BadGatewayException('Could not verify the payment with payOS.');
    }
  }

  async syncPayment(actor: HumanPrincipal, subscriptionId: string) {
    const subscription = await this.graph.transact((session) =>
      this.subscriptions.findById(subscriptionId, session),
    );
    if (
      !subscription ||
      (subscription.userId !== actor.userId && actor.role !== UserRole.ADMIN)
    ) {
      throw new NotFoundException('Subscription not found.');
    }
    if (!subscription.paymentOrderCode || !subscription.paymentLinkExpiresAt)
      throw new ConflictException('No checkout has been started.');
    return this.applyPaymentStatus(
      subscription.paymentOrderCode,
      await this.payos.getLink(subscription.paymentOrderCode),
    );
  }

  async paymentWebhook(body: unknown) {
    const payment = this.payos.verifyWebhook(body);
    const subscription = await this.subscriptions.findByPaymentOrderCode(
      payment.orderCode,
    );
    if (
      !subscription?.paymentLinkExpiresAt ||
      subscription.paidAt ||
      payment.code !== '00'
    )
      return;
    const link = await this.payos.getLink(payment.orderCode);
    if (!link || link.id !== payment.paymentLinkId) {
      throw new BadGatewayException('payOS returned a different payment link.');
    }
    const result = await this.applyPaymentStatus(payment.orderCode, link);
    if (
      result.paymentStatus === 'PENDING' ||
      result.paymentStatus === 'PROCESSING'
    ) {
      throw new ServiceUnavailableException(
        'Payment has not settled at payOS.',
      );
    }
  }

  private async applyPaymentStatus(
    orderCode: number,
    link: Awaited<ReturnType<PayosClient['getLink']>>,
    attemptId?: string,
  ) {
    if (
      link &&
      (link.orderCode !== orderCode || link.amount !== PLUS_PRICE_VND)
    ) {
      throw new BadGatewayException(
        'payOS returned a different order or amount.',
      );
    }
    const result = await this.graph.mutateGraph(async (session) => {
      const subscription = await this.subscriptions.findByPaymentOrderCode(
        orderCode,
        session,
      );
      if (!subscription) throw new NotFoundException('Subscription not found.');
      if (attemptId && subscription.paymentCheckoutAttemptId !== attemptId) {
        throw new ConflictException(CHECKOUT_IN_PROGRESS);
      }
      if (subscription.paidAt) {
        return { status: subscription.status, paymentStatus: 'PAID' };
      }
      if (
        subscription.paymentClosedAt ||
        subscription.status !== SubscriptionStatus.PENDING
      ) {
        return { status: subscription.status, paymentStatus: 'CLOSED' };
      }
      if (
        link &&
        subscription.paymentLinkId &&
        link.id !== subscription.paymentLinkId
      ) {
        throw new ConflictException(
          'Payment link does not match the reserved checkout.',
        );
      }

      if (link?.status === 'PAID') {
        if (
          link.amountPaid !== PLUS_PRICE_VND ||
          link.amountRemaining !== 0 ||
          !subscription.approvedBy
        ) {
          throw new ConflictException(
            'Payment amounts or approval do not match.',
          );
        }
        const active = await this.subscriptions.findForUser(
          subscription.userId,
          SubscriptionStatus.ACTIVE,
          session,
        );
        const user = await this.identities.findActiveUser(
          subscription.userId,
          session,
        );
        await this.subscriptions.updatePayment(
          subscription._id,
          {
            paidAt: new Date(),
            paymentLinkId: link.id,
            paymentCheckoutUrl: null,
          },
          session,
        );
        await this.activate(
          subscription,
          active,
          user?.maxAgentsAllowed ??
            active?.maxAgentsAllowed ??
            PLAN_QUOTAS.FREE,
          subscription.approvedBy,
          session,
          true,
        );
        return {
          status: SubscriptionStatus.ACTIVE,
          paymentStatus: 'PAID',
          notification: user && {
            subscriptionId: subscription._id,
            userId: subscription.userId,
            email: user.email,
            plan: subscription.plan,
            maxAgentsAllowed: subscription.maxAgentsAllowed,
          },
        };
      }

      const passedExpiry =
        (subscription.paymentLinkExpiresAt?.getTime() ?? Infinity) <=
        Date.now();
      const closed = link
        ? ['CANCELLED', 'EXPIRED'].includes(link.status) &&
          link.amountPaid === 0
        : passedExpiry && !subscription.paymentLinkId;
      if (closed) {
        await this.subscriptions.updatePayment(
          subscription._id,
          { paymentClosedAt: new Date(), paymentCheckoutUrl: null },
          session,
        );
        return { status: subscription.status, paymentStatus: 'CLOSED' };
      }
      const checkoutUrl =
        link?.status === 'PENDING' && !passedExpiry
          ? `https://pay.payos.vn/web/${link.id}`
          : null;
      if (
        link &&
        (!subscription.paymentLinkId ||
          (subscription.paymentCheckoutUrl ?? null) !== checkoutUrl)
      ) {
        await this.subscriptions.updatePayment(
          subscription._id,
          { paymentLinkId: link.id, paymentCheckoutUrl: checkoutUrl },
          session,
        );
      }
      return {
        status: subscription.status,
        paymentStatus: link?.status ?? 'PENDING',
        ...(checkoutUrl && { checkoutUrl }),
      };
    });

    const { notification, ...response } = result;
    if (notification) this.events.emit(SUBSCRIPTION_APPROVED, notification);
    return response;
  }

  private requireCheckoutClosed(subscription: SubscriptionEntity) {
    if (
      subscription.paymentLinkExpiresAt &&
      !subscription.paymentClosedAt &&
      !subscription.paidAt
    ) {
      throw new ConflictException(
        'Reconcile the open payOS checkout before ending this subscription.',
      );
    }
  }

  async cancel(actor: HumanPrincipal, subscriptionId: string) {
    return this.graph.mutateGraph(async (session) => {
      const user = await this.requireActiveUser(actor, session);
      const subscription = await this.subscriptions.findById(
        subscriptionId,
        session,
      );
      if (subscription?.userId !== user._id)
        throw new NotFoundException('Subscription not found');

      if (subscription.status === SubscriptionStatus.CANCELLED) {
        const active = await this.subscriptions.findForUser(
          user._id,
          SubscriptionStatus.ACTIVE,
          session,
        );
        return {
          subscriptionId,
          status: subscription.status,
          maxAgentsAllowed: user.maxAgentsAllowed,
          ...(active && { active: this.toResponse(active) }),
        };
      }
      if (
        subscription.status === SubscriptionStatus.SUPERSEDED ||
        subscription.status === SubscriptionStatus.REJECTED ||
        subscription.status === SubscriptionStatus.EXPIRED
      ) {
        throw new ConflictException('Subscription has already ended');
      }

      this.requireCheckoutClosed(subscription);
      const wasActive = subscription.status === SubscriptionStatus.ACTIVE;
      if (wasActive && subscription.plan === SubscriptionPlan.FREE)
        throw new ConflictException('The Free plan stays active.');
      const now = new Date();
      await this.subscriptions.end(
        subscriptionId,
        SubscriptionStatus.CANCELLED,
        now,
        session,
      );
      const active = wasActive
        ? await this.fallbackToFree(user._id, now, session)
        : undefined;
      await this.audit.append(
        {
          actorId: user._id,
          actorType: ActorType.HUMAN,
          targetId: user._id,
          action: 'SUBSCRIPTION_CANCELLED',
          metadata: {
            subscriptionId,
            plan: subscription.plan,
            previousStatus: subscription.status,
          },
        },
        session,
      );
      return {
        subscriptionId,
        status: SubscriptionStatus.CANCELLED,
        maxAgentsAllowed: active?.maxAgentsAllowed ?? user.maxAgentsAllowed,
        ...(active && { active: this.toResponse(active) }),
      };
    });
  }

  async expirePaidSubscriptions() {
    const now = new Date();
    for (const { id } of await this.subscriptions.expiredPaidSubscriptions(now)) {
      await this.graph.mutateGraph(async (session) => {
        const subscription = await this.subscriptions.findById(id, session);
        if (
          subscription?.status !== SubscriptionStatus.ACTIVE ||
          subscription.plan === SubscriptionPlan.FREE ||
          !subscription.expiresAt ||
          subscription.expiresAt > now
        )
          return;

        await this.subscriptions.end(
          id,
          SubscriptionStatus.EXPIRED,
          now,
          session,
        );
        await this.fallbackToFree(subscription.userId, now, session);
        await this.audit.append(
          {
            actorId: 'subscription-expiry',
            actorType: ActorType.MACHINE,
            targetId: subscription.userId,
            action: 'SUBSCRIPTION_EXPIRED',
            metadata: { subscriptionId: id, plan: subscription.plan },
          },
          session,
        );
      });
    }
  }

  private async fallbackToFree(
    userId: string,
    now: Date,
    session: ClientSession,
  ) {
    const subscription: SubscriptionEntity = {
      _id: randomUUID(),
      userId,
      plan: SubscriptionPlan.FREE,
      status: SubscriptionStatus.ACTIVE,
      maxAgentsAllowed: PLAN_QUOTAS.FREE,
      requestedAt: now,
      approvedAt: now,
      expiresAt: null,
    };
    await this.subscriptions.create(subscription, session);
    await this.subscriptions.setQuota(userId, PLAN_QUOTAS.FREE, session);
    await this.subscriptions.reconcileAgentQuota(
      userId,
      PLAN_QUOTAS.FREE,
      session,
    );
    return subscription;
  }

  async reject(actor: HumanPrincipal, subscriptionId: string) {
    return this.graph.mutateGraph(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.ADMIN,
        session,
        actor.authVersion,
      );
      const subscription = await this.subscriptions.findById(
        subscriptionId,
        session,
      );
      if (!subscription) throw new NotFoundException('Subscription not found.');
      if (subscription.status === SubscriptionStatus.REJECTED) {
        return { subscriptionId, status: subscription.status };
      }
      if (subscription.status !== SubscriptionStatus.PENDING) {
        throw new ConflictException('Only pending requests can be rejected.');
      }
      this.requireCheckoutClosed(subscription);
      await this.subscriptions.end(
        subscriptionId,
        SubscriptionStatus.REJECTED,
        new Date(),
        session,
      );
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'SUBSCRIPTION_REJECTED',
          targetId: subscription.userId,
          metadata: { subscriptionId, plan: subscription.plan },
        },
        session,
      );
      return { subscriptionId, status: SubscriptionStatus.REJECTED };
    });
  }

  @OnEvent(USER_DELETED, { suppressErrors: false })
  async cancelDeletedAccountSubscriptions({ userId, session }: UserDeleted) {
    const pending = await this.subscriptions.findForUser(
      userId,
      SubscriptionStatus.PENDING,
      session,
    );
    if (pending) this.requireCheckoutClosed(pending);
    await this.subscriptions.cancelCurrentForUser(userId, session);
  }

  async listPending(after: string | undefined, plan?: SubscriptionPlan) {
    const rows = await this.subscriptions.pendingRequests(
      after,
      PAGE_SIZE + 1,
      plan,
    );
    const requests = rows
      .slice(0, PAGE_SIZE)
      .map(({ _id, ...row }) => ({ subscriptionId: _id, ...row }));
    return {
      requests,
      nextCursor:
        rows.length > PAGE_SIZE ? requests[PAGE_SIZE - 1].userId : null,
    };
  }

  current(actor: HumanPrincipal) {
    return this.graph.transact(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const active = await this.subscriptions.findForUser(
        actor.userId,
        SubscriptionStatus.ACTIVE,
        session,
      );
      const pending = await this.subscriptions.findForUser(
        actor.userId,
        SubscriptionStatus.PENDING,
        session,
      );
      return {
        maxAgentsAllowed: user.maxAgentsAllowed,
        active: active && this.toResponse(active),
        pending: pending && this.toResponse(pending),
      };
    });
  }

  private toResponse({
    _id,
    userId: _userId,
    paymentOrderCode,
    paymentCheckoutUrl: _paymentCheckoutUrl,
    paymentCheckoutAttemptId: _paymentCheckoutAttemptId,
    paymentCheckoutAttemptExpiresAt: _paymentCheckoutAttemptExpiresAt,
    ...record
  }: SubscriptionEntity) {
    return {
      subscriptionId: _id,
      ...record,
      ...(record.paymentLinkExpiresAt && { paymentOrderCode }),
    };
  }

  async history(actor: HumanPrincipal, before?: string) {
    const rows = await this.subscriptions.history(
      actor.userId,
      before,
      PAGE_SIZE + 1,
    );
    const subscriptions = rows
      .slice(0, PAGE_SIZE)
      .map((row) => this.toResponse(row));
    return {
      subscriptions,
      nextCursor:
        rows.length > PAGE_SIZE
          ? subscriptions[PAGE_SIZE - 1].subscriptionId
          : null,
    };
  }

  private async requireActiveUser(
    actor: HumanPrincipal,
    session: ClientSession,
  ) {
    const user = await this.identities.findActiveUser(actor.userId, session);
    if (!user || user.authVersion !== actor.authVersion)
      throw new UnauthorizedException();
    return user;
  }
}
