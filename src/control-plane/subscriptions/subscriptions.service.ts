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
const PAYMENT_LINK_LIFETIME_MS = 15 * 60 * 1000;

function isUnpaidClosedLink(
  link: NonNullable<Awaited<ReturnType<PayosClient['getLink']>>>,
) {
  return (
    ['CANCELLED', 'EXPIRED'].includes(link.status) && link.amountPaid === 0
  );
}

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
        requiresApproval: plan === SubscriptionPlan.FREE,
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
    const status =
      plan === SubscriptionPlan.PLUS
        ? SubscriptionStatus.AWAITING_PAYMENT
        : SubscriptionStatus.PENDING;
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
      if (await this.subscriptions.findOpenForUser(user._id, session)) {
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
          status,
          requestedAt: new Date(),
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
    if (status === SubscriptionStatus.PENDING) {
      this.events.emit(SUBSCRIPTION_REQUESTED, {
        subscriptionId,
        userId: user._id,
        email: user.email,
        plan,
        maxAgentsAllowed,
      });
    }
    return {
      message:
        status === SubscriptionStatus.AWAITING_PAYMENT
          ? 'Subscription is awaiting payment'
          : 'Subscription request is pending admin approval',
      subscriptionId,
      plan,
      status,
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
      if (
        pending?.status !== SubscriptionStatus.PENDING ||
        pending.plan !== SubscriptionPlan.FREE
      ) {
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
      await this.activate(pending, active, session, actor.userId);
      return {
        subscriptionId: pending._id,
        userId: user._id,
        email: user.email,
        plan: pending.plan,
        maxAgentsAllowed: pending.maxAgentsAllowed,
        status: SubscriptionStatus.ACTIVE as const,
      };
    });

    this.events.emit(SUBSCRIPTION_APPROVED, result);
    const { email: _email, ...response } = result;
    return { message: 'Subscription activated', ...response };
  }

  private async activate(
    pending: SubscriptionEntity,
    active: SubscriptionEntity | null,
    session: ClientSession,
    approvedBy?: string,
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
    const maxAgentsAllowed = PLAN_QUOTAS[pending.plan];
    const paid = approvedBy === undefined;
    await this.subscriptions.activate(
      pending._id,
      maxAgentsAllowed,
      approvedBy ? { approvedBy, approvedAt: now } : undefined,
      session,
    );
    await this.subscriptions.setQuota(
      pending.userId,
      maxAgentsAllowed,
      session,
    );
    await this.audit.append(
      {
        actorId: approvedBy ?? 'payOS',
        actorType: paid ? ActorType.MACHINE : ActorType.HUMAN,
        targetId: pending.userId,
        action: paid
          ? 'SUBSCRIPTION_PAYMENT_CONFIRMED'
          : pending.plan === SubscriptionPlan.FREE
            ? 'FREE_TIER_ENROLLED'
            : 'SUBSCRIPTION_APPROVED',
        metadata: {
          subscriptionId: pending._id,
          plan: pending.plan,
          maxAgentsAllowed,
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
    const subscription = await this.graph.mutateGraph(async (session) => {
      await this.requireActiveUser(actor, session);
      const current = await this.subscriptions.findOwnedForUpdate(
        subscriptionId,
        actor.userId,
        session,
      );
      if (!current) throw new NotFoundException('Subscription not found.');
      if (
        current.status !== SubscriptionStatus.AWAITING_PAYMENT ||
        current.plan !== SubscriptionPlan.PLUS
      ) {
        throw new ConflictException(
          'The subscription is not awaiting payment.',
        );
      }
      const now = Date.now();
      if ((current.paymentCheckoutAttemptExpiresAt?.getTime() ?? 0) > now)
        throw new ConflictException(CHECKOUT_IN_PROGRESS);

      await this.subscriptions.updatePayment(
        subscriptionId,
        {
          paymentCheckoutAttemptId: attemptId,
          paymentCheckoutAttemptExpiresAt: new Date(
            now + CHECKOUT_LOCK_SECONDS * 1000,
          ),
        },
        session,
      );
      return current;
    });

    try {
      let code = subscription.paymentOrderCode;
      let expiresAt = subscription.paymentLinkExpiresAt;
      let link =
        code && expiresAt
          ? await this.findPayosLink(code, subscription.paymentLinkId)
          : null;
      if (
        link &&
        (link.orderCode !== code ||
          (subscription.paymentLinkId &&
            link.id !== subscription.paymentLinkId))
      ) {
        throw new BadGatewayException(
          'payOS returned a different payment link.',
        );
      }

      // Retire the previous unpaid checkout before issuing a replacement.
      if (
        code &&
        link?.status === 'PENDING' &&
        link.amountPaid === 0 &&
        (link.amount !== PLUS_PRICE_VND ||
          (expiresAt && expiresAt.getTime() <= Date.now()))
      ) {
        link = await this.payos.cancelLink(
          link.id,
          'Replacing expired or outdated checkout',
        );
        if (
          link &&
          (link.orderCode !== code ||
            (subscription.paymentLinkId &&
              link.id !== subscription.paymentLinkId))
        ) {
          throw new BadGatewayException(
            'payOS returned a different payment link.',
          );
        }
      }

      if (!link || isUnpaidClosedLink(link)) {
        // After an ambiguous POST failure, retry the same order while it is
        // still valid. A confirmed or imported link that disappears gets a new order.
        if (
          !code ||
          !expiresAt ||
          expiresAt.getTime() <= Date.now() ||
          !subscription.paymentOrderUnconfirmed ||
          link
        ) {
          ({ code, expiresAt } = await this.reservePaymentOrder(
            actor.userId,
            subscriptionId,
            attemptId,
          ));
        }
        link = await this.createCheckoutLink(code, expiresAt);
      }

      if (code !== link.orderCode)
        throw new BadGatewayException('payOS returned a different order.');
      const result = await this.applyPaymentStatus(code, link, attemptId);
      return {
        subscriptionId,
        orderCode: link.orderCode,
        amount: PLUS_PRICE_VND,
        currency: 'VND' as const,
        ...result,
      };
    } finally {
      await this.subscriptions
        .releaseCheckoutAttempt(subscriptionId, attemptId)
        .catch(() => {
          this.logger.warn('Could not release the PostgreSQL checkout lease.');
        });
    }
  }

  private reservePaymentOrder(
    userId: string,
    subscriptionId: string,
    attemptId: string,
  ) {
    return this.graph.mutateGraph(async (session) => {
      const current = await this.subscriptions.findOwnedForUpdate(
        subscriptionId,
        userId,
        session,
      );
      if (
        current?.status !== SubscriptionStatus.AWAITING_PAYMENT ||
        current.paymentCheckoutAttemptId !== attemptId
      ) {
        throw new ConflictException(
          'The subscription is not awaiting payment.',
        );
      }
      const code = await this.subscriptions.allocatePaymentOrderCode(session);
      const expiresAt = new Date(Date.now() + PAYMENT_LINK_LIFETIME_MS);
      await this.subscriptions.updatePayment(
        subscriptionId,
        {
          paymentOrderCode: code,
          paymentOrderUnconfirmed: true,
          paymentLinkExpiresAt: expiresAt,
          paymentLinkId: null,
          paymentCheckoutUrl: null,
          paymentClosedAt: null,
        },
        session,
      );
      return { code, expiresAt };
    });
  }

  private async createCheckoutLink(code: number, expiresAt: Date) {
    let created;
    try {
      created = await this.payos.createLink(code, expiresAt);
    } catch (error) {
      // The provider may have completed creation before the response timed out.
      const recovered = await this.payos.getLink(code).catch(() => null);
      if (recovered) return recovered;
      throw error;
    }
    if (
      !created ||
      created.orderCode !== code ||
      created.amount !== PLUS_PRICE_VND
    )
      throw new BadGatewayException(
        'payOS returned a different order or amount.',
      );
    return {
      id: created.paymentLinkId,
      orderCode: code,
      amount: created.amount,
      amountPaid: 0,
      amountRemaining: created.amount,
      status: 'PENDING',
    };
  }

  private async findPayosLink(
    orderCode: number,
    paymentLinkId?: string | null,
  ) {
    const link = await this.payos.getLink(orderCode);
    return link ?? (paymentLinkId ? this.payos.getLink(paymentLinkId) : null);
  }

  async syncPayment(actor: HumanPrincipal, subscriptionId: string) {
    const subscription = await this.graph.transact(async (session) => {
      const user = await this.requireActiveUser(actor, session);
      const record = await this.subscriptions.findById(subscriptionId, session);
      if (
        !record ||
        (record.userId !== user._id && user.role !== UserRole.ADMIN)
      ) {
        throw new NotFoundException('Subscription not found.');
      }
      return record;
    });
    if (subscription.paidAt)
      return { status: subscription.status, paymentStatus: 'PAID' };
    if (!subscription.paymentOrderCode || !subscription.paymentLinkExpiresAt)
      throw new ConflictException('No checkout has been started.');
    return this.applyPaymentStatus(
      subscription.paymentOrderCode,
      await this.findPayosLink(
        subscription.paymentOrderCode,
        subscription.paymentLinkId,
      ),
    );
  }

  async paymentWebhook(body: unknown) {
    const payment = this.payos.verifyWebhook(body);
    const subscription = await this.subscriptions.findByPaymentOrderCode(
      payment.orderCode,
    );
    if (
      !subscription?.paymentLinkExpiresAt ||
      subscription.status !== SubscriptionStatus.AWAITING_PAYMENT ||
      payment.code !== '00'
    )
      return;
    if (payment.amount !== PLUS_PRICE_VND)
      throw new BadRequestException('Unexpected payOS payment amount.');
    const link = await this.findPayosLink(
      payment.orderCode,
      payment.paymentLinkId,
    );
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
        subscription.status !== SubscriptionStatus.AWAITING_PAYMENT ||
        subscription.plan !== SubscriptionPlan.PLUS ||
        !subscription.paymentLinkExpiresAt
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
        if (link.amountPaid !== PLUS_PRICE_VND || link.amountRemaining !== 0) {
          throw new ConflictException('Payment amounts do not match.');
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
        if (!user)
          throw new ConflictException('Subscription owner is inactive.');
        await this.subscriptions.updatePayment(
          subscription._id,
          {
            paidAt: new Date(),
            paymentOrderUnconfirmed: false,
            paymentLinkId: link.id,
            paymentCheckoutUrl: null,
          },
          session,
        );
        await this.activate(subscription, active, session);
        return {
          status: SubscriptionStatus.ACTIVE,
          paymentStatus: 'PAID',
          notification: {
            subscriptionId: subscription._id,
            userId: subscription.userId,
            email: user.email,
            plan: subscription.plan,
            maxAgentsAllowed: PLAN_QUOTAS.PLUS,
          },
        };
      }

      const passedExpiry =
        (subscription.paymentLinkExpiresAt?.getTime() ?? Infinity) <=
        Date.now();
      if (link && isUnpaidClosedLink(link)) {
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
          {
            paymentLinkId: link.id,
            paymentCheckoutUrl: checkoutUrl,
            paymentOrderUnconfirmed: false,
          },
          session,
        );
      }
      return {
        status: subscription.status,
        paymentStatus: link?.status ?? 'MISSING',
        ...(checkoutUrl && { checkoutUrl }),
      };
    });

    const { notification, ...response } = result;
    if (notification) this.events.emit(SUBSCRIPTION_APPROVED, notification);
    return response;
  }

  async cancel(actor: HumanPrincipal, subscriptionId: string) {
    const { checkout, ...response } = await this.graph.mutateGraph(
      async (session) => {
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
            checkout: subscription,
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
          checkout: wasActive ? undefined : subscription,
          maxAgentsAllowed: active?.maxAgentsAllowed ?? user.maxAgentsAllowed,
          ...(active && { active: this.toResponse(active) }),
        };
      },
    );
    if (checkout) await this.closeCancelledCheckout(checkout);
    return response;
  }

  async closeCancelledCheckouts() {
    if (!this.payos.enabled) return;
    for (const checkout of await this.subscriptions.cancelledCheckouts(
      new Date(),
    )) {
      await this.closeCancelledCheckout(checkout);
    }
  }

  private async closeCancelledCheckout(subscription: SubscriptionEntity) {
    const { paymentOrderCode: code, paymentLinkExpiresAt: expiresAt } =
      subscription;
    if (
      !this.payos.enabled ||
      !code ||
      !expiresAt ||
      subscription.paidAt ||
      subscription.paymentClosedAt ||
      (subscription.paymentCheckoutAttemptExpiresAt?.getTime() ?? 0) >
        Date.now()
    ) {
      return;
    }

    try {
      let link = await this.findPayosLink(code, subscription.paymentLinkId);
      if (
        link &&
        (link.orderCode !== code ||
          (subscription.paymentLinkId &&
            link.id !== subscription.paymentLinkId))
      ) {
        this.logger.warn(
          `payOS returned a different link for cancelled order ${code}.`,
        );
        return;
      }
      if (link?.status === 'PENDING' && link.amountPaid === 0) {
        link = await this.payos.cancelLink(
          link.id,
          'Subscription was cancelled',
        );
      }
      if (
        !link &&
        subscription.paymentOrderUnconfirmed &&
        expiresAt > new Date()
      ) {
        // An earlier POST may still complete after a timeout.
        return;
      }
      if (link) {
        if (link.amountPaid > 0) {
          this.logger.warn(
            `Cancelled subscription ${subscription._id} received payment for payOS order ${code}.`,
          );
        } else if (!isUnpaidClosedLink(link)) {
          return;
        }
      }
      await this.subscriptions.closeCancelledCheckout(subscription._id, code);
    } catch {
      this.logger.warn(
        `Could not close payOS order ${code} for cancelled subscription ${subscription._id}.`,
      );
    }
  }

  async expirePaidSubscriptions() {
    const now = new Date();
    for (const { id } of await this.subscriptions.expiredPaidSubscriptions(
      now,
    )) {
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
      const pending = await this.subscriptions.findOpenForUser(
        actor.userId,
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
    paymentOrderUnconfirmed: _paymentOrderUnconfirmed,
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
