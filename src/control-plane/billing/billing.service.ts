import { randomInt, randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model } from 'mongoose';
import { applicationConfig } from '../../config/application.config.js';
import { postgresFor } from '../../storage/postgres-storage.js';
import { AgentRepository } from '../agents/agent.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import type { HumanPrincipal } from '../identity/guards/human-auth.guard.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import { UsersService } from '../identity/users.service.js';
import { PayosClient, PayosDuplicateOrderError } from './payos.client.js';
import {
  MAX_ORDER_QUANTITY,
  QuotaOrderEntity,
  QuotaOrderStatus,
} from './quota-order.entity.js';

const PAGE_SIZE = 50;
const CHECKOUT_LIFETIME_MS = 15 * 60_000;
const MAX_CHECKOUT_ATTEMPTS = 3;
const ORDER_CODES_PER_MILLISECOND = 1_000;
const { PENDING_PAYMENT, PAID, CANCELLED, EXPIRED } = QuotaOrderStatus;

type PaymentLink = NonNullable<Awaited<ReturnType<PayosClient['getLink']>>>;

function checkoutUrl(order: QuotaOrderEntity) {
  return order.status === PENDING_PAYMENT && order.expiresAt > new Date()
    ? (order.checkoutUrl ?? null)
    : null;
}

function orderResponse(order: QuotaOrderEntity) {
  return {
    orderId: order._id,
    orderCode: order.orderCode,
    quantity: order.quantity,
    unitPrice: order.unitPrice,
    totalAmount: order.totalAmount,
    status: order.status,
    checkoutUrl: checkoutUrl(order),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    expiresAt: order.expiresAt,
    paidAt: order.paidAt,
  };
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    @InjectModel(QuotaOrderEntity.name)
    private readonly orders: Model<QuotaOrderEntity>,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @Inject(PayosClient) private readonly payos: PayosClient,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  quota(actor: HumanPrincipal, before?: number) {
    return this.identities.transact(async (session) => {
      const { agentQuota } = await this.users.requireCurrentRole(
        actor.userId,
        UserRole.USER,
        session,
        actor.authVersion,
      );
      const usedAgents = await this.agents.countTowardQuota(
        actor.userId,
        session,
      );
      const orders = await this.orders
        .find({
          userId: actor.userId,
          ...(before !== undefined && { orderCode: { $lt: before } }),
        })
        .sort({ orderCode: -1 })
        .limit(PAGE_SIZE + 1)
        .session(session)
        .lean()
        .exec();
      const ordersHistory = orders.slice(0, PAGE_SIZE).map(orderResponse);
      return {
        agentQuota,
        usedAgents,
        availableSlots: Math.max(0, agentQuota - usedAgents),
        ordersHistory,
        nextCursor:
          orders.length > PAGE_SIZE
            ? String(ordersHistory[PAGE_SIZE - 1].orderCode)
            : null,
        unitPrice: this.config.agentSlotPriceVnd,
        maxQuantity: MAX_ORDER_QUANTITY,
        checkoutEnabled: this.payos.enabled,
      };
    });
  }

  async createOrder(actor: HumanPrincipal, quantity: number) {
    if (!this.payos.enabled)
      throw new ServiceUnavailableException('payOS is not configured.');
    const unitPrice = this.config.agentSlotPriceVnd;
    const totalAmount = unitPrice * quantity;
    let order: QuotaOrderEntity = await this.identities.transact(
      async (session) => {
        await this.users.requireCurrentRole(
          actor.userId,
          UserRole.USER,
          session,
          actor.authVersion,
        );
        return new this.orders({
          _id: randomUUID(),
          userId: actor.userId,
          orderCode: await this.allocateOrderCode(session),
          status: PENDING_PAYMENT,
          quantity,
          unitPrice,
          totalAmount,
          expiresAt: new Date(Date.now() + CHECKOUT_LIFETIME_MS),
        }).save({ session });
      },
    );

    // If payOS accepted the request before a timeout, the reserved code lets
    // a later webhook or sync reconcile the order.
    let created: Awaited<ReturnType<PayosClient['createLink']>>;
    for (let attempt = 1; ; attempt++) {
      try {
        created = await this.payos.createLink(
          order.orderCode,
          totalAmount,
          order.expiresAt,
        );
        break;
      } catch (error) {
        if (!(error instanceof BadGatewayException)) throw error;
        if (!(error instanceof PayosDuplicateOrderError)) {
          throw new ServiceUnavailableException(
            'Could not create a payOS payment link.',
          );
        }

        // A confirmed collision belongs to another payment. Never adopt its link.
        const unlinkedOrder = {
          _id: order._id,
          orderCode: order.orderCode,
          status: PENDING_PAYMENT,
          paymentLinkId: { $exists: false },
        };
        if (attempt === MAX_CHECKOUT_ATTEMPTS) {
          await this.orders.deleteOne(unlinkedOrder).exec();
          throw new ServiceUnavailableException(
            'Could not allocate a payOS order code.',
          );
        }
        const replacement = await this.identities.transact(async (session) =>
          this.orders
            .findOneAndUpdate(
              unlinkedOrder,
              { $set: { orderCode: await this.allocateOrderCode(session) } },
              { session, returnDocument: 'after' },
            )
            .lean()
            .exec(),
        );
        if (!replacement) {
          throw new ConflictException(
            'Order changed while creating checkout. Refresh order history.',
          );
        }
        order = replacement;
      }
    }
    if (
      !created ||
      created.orderCode !== order.orderCode ||
      created.amount !== totalAmount
    ) {
      throw new ServiceUnavailableException(
        'payOS returned a different order or amount.',
      );
    }
    const linked = await this.orders
      .findOneAndUpdate(
        {
          _id: order._id,
          status: PENDING_PAYMENT,
          $or: [
            { paymentLinkId: { $exists: false } },
            { paymentLinkId: created.paymentLinkId },
          ],
        },
        {
          $set: {
            checkoutUrl: created.checkoutUrl,
            paymentLinkId: created.paymentLinkId,
          },
        },
        { returnDocument: 'after' },
      )
      .lean()
      .exec();
    if (!linked || linked.expiresAt <= new Date()) {
      throw new ConflictException(
        'Order is no longer awaiting checkout. Refresh order history.',
      );
    }
    return orderResponse(linked);
  }

  private async allocateOrderCode(session: ClientSession) {
    const postgres = postgresFor(this.orders.db);
    // Serialize sequence updates across instances and keep codes above the
    // current time floor even when a database is rebuilt.
    await postgres.query('SELECT pg_advisory_xact_lock(29831, 2)', [], session);
    const timeFloor =
      Date.now() * ORDER_CODES_PER_MILLISECOND +
      randomInt(ORDER_CODES_PER_MILLISECOND);
    if (!Number.isSafeInteger(timeFloor) || timeFloor <= 0) {
      throw new ServiceUnavailableException(
        'Could not allocate a payOS order code.',
      );
    }
    const [{ code }] = await postgres.query<{ code: string }>(
      `SELECT setval(
         'quota_payment_order_code',
         GREATEST(nextval('quota_payment_order_code'), $1::bigint)
       ) AS code`,
      [timeFloor],
      session,
    );
    return Number(code);
  }

  async sync(actor: HumanPrincipal, orderCode: number) {
    const order = await this.findOwnedOrder(actor, orderCode);
    return orderResponse(await this.reconcile(order, 'sync'));
  }

  async cancel(actor: HumanPrincipal, orderCode: number) {
    const order = await this.findOwnedOrder(actor, orderCode);
    return orderResponse(await this.reconcile(order, 'cancel'));
  }

  async webhook(body: unknown) {
    const transfer = this.payos.verifyWebhook(body);
    // payOS sends a signed sample on webhook registration, which has no local order.
    if (transfer.code !== '00') return;
    const order = await this.orders
      .findOne({ orderCode: transfer.orderCode })
      .lean()
      .exec();
    if (!order) return;
    if (
      transfer.amount !== order.totalAmount ||
      (order.paymentLinkId && transfer.paymentLinkId !== order.paymentLinkId)
    ) {
      throw new BadRequestException('payOS payment does not match the order.');
    }
    if (order.status !== PENDING_PAYMENT) return;

    const link = await this.lookup(order, transfer.paymentLinkId);
    if (!link || link.id !== transfer.paymentLinkId || link.status !== 'PAID') {
      throw new BadGatewayException('payOS has not confirmed the payment.');
    }
    await this.confirmPayment(order, link);
  }

  async expireOrders() {
    const storage = postgresFor(this.orders.db);
    await storage.query(`
      UPDATE quota_orders
      SET status = 'CANCELLED', "nextReconcileAt" = NULL, "updatedAt" = now()
      WHERE status = 'PENDING_PAYMENT'
        AND "expiresAt" <= now()
        AND NULLIF(btrim("paymentLinkId"), '') IS NULL
    `);
    if (!this.payos.enabled) return;
    // Advancing the retry time claims the order across workers without holding a
    // database lock while calling payOS. A crashed worker leaves it retryable.
    const claimed = await storage.query<{ id: string }>(`
      WITH due AS (
        SELECT id FROM quota_orders
        WHERE status = 'PENDING_PAYMENT'
          AND "expiresAt" <= now()
          AND NULLIF(btrim("paymentLinkId"), '') IS NOT NULL
          AND COALESCE("nextReconcileAt", "expiresAt") <= now()
        ORDER BY COALESCE("nextReconcileAt", "expiresAt"), "orderCode"
        LIMIT 10 FOR UPDATE SKIP LOCKED
      )
      UPDATE quota_orders AS orders
      SET "nextReconcileAt" = now() + LEAST(
          interval '30 minutes',
          interval '1 minute' * power(2, orders."reconcileAttempts")
        ),
        "reconcileAttempts" = LEAST(orders."reconcileAttempts" + 1, 5)
      FROM due WHERE orders.id = due.id
      RETURNING orders.id
    `);
    if (!claimed.length) return;
    const orders = await this.orders
      .find({
        _id: { $in: claimed.map(({ id }) => id) },
        status: PENDING_PAYMENT,
      })
      .lean()
      .exec();
    await Promise.all(
      orders.map((order) =>
        this.reconcile(order, 'expire').catch((error: unknown) => {
          const reason = error instanceof HttpException
            ? error.message
            : error instanceof Error
              ? error.name
              : 'Unknown error';
          this.logger.warn(
            `Could not reconcile expired quota order ${order.orderCode}. ${reason}`,
          );
        }),
      ),
    );
  }

  private async findOwnedOrder({ userId }: HumanPrincipal, orderCode: number) {
    const order = await this.orders
      .findOne({ userId, orderCode })
      .lean()
      .exec();
    if (!order) throw new NotFoundException('Quota order not found.');
    return order;
  }

  private validateLink(order: QuotaOrderEntity, link: PaymentLink) {
    if (
      link.orderCode !== order.orderCode ||
      link.amount !== order.totalAmount ||
      (order.paymentLinkId && link.id !== order.paymentLinkId)
    ) {
      throw new BadGatewayException('payOS payment does not match the order.');
    }
  }

  private async lookup(
    order: QuotaOrderEntity,
    paymentLinkId = order.paymentLinkId,
  ) {
    const link =
      (paymentLinkId ? await this.payos.getLink(paymentLinkId) : null) ??
      (await this.payos.getLink(order.orderCode));
    if (link) this.validateLink(order, link);
    return link;
  }

  private async reconcile(
    order: QuotaOrderEntity,
    intent: 'sync' | 'cancel' | 'expire',
  ) {
    if (order.status !== PENDING_PAYMENT) return order;
    const expired = order.expiresAt <= new Date();
    const cancel = intent === 'cancel';
    let link = await this.lookup(order);
    if (!link) {
      if (expired) return this.transition(order, EXPIRED);
      if (cancel)
        throw new ConflictException(
          'Payment link is still being created. Try again shortly.',
        );
      return order;
    }
    if (
      (cancel || expired) &&
      link.status === 'PENDING' &&
      link.amountPaid === 0
    ) {
      let cancelled: PaymentLink | null;
      try {
        cancelled = await this.payos.cancelLink(
          link.id,
          cancel ? 'Cancelled by user' : 'Order expired',
        );
      } catch (error) {
        // Payment or another cancellation can win the race at payOS.
        cancelled = await this.lookup(order, link.id);
        if (!cancelled || ['PENDING', 'PROCESSING'].includes(cancelled.status))
          throw error;
      }
      if (!cancelled) return order;
      this.validateLink(order, cancelled);
      if (cancelled.id !== link.id) {
        throw new BadGatewayException(
          'payOS returned a different payment link.',
        );
      }
      link = cancelled;
      if (
        expired &&
        !cancel &&
        link.status === 'CANCELLED' &&
        link.amountPaid === 0
      )
        return this.transition(order, EXPIRED, link.id);
    }

    if (link.status === 'PAID') {
      if (cancel)
        throw new ConflictException(
          'Payment already completed. Sync the order to update your quota.',
        );
      return this.confirmPayment(order, link);
    }
    if (link.amountPaid === 0) {
      if (link.status === 'EXPIRED' || (expired && link.status === 'FAILED'))
        return this.transition(order, EXPIRED, link.id);
      if (link.status === 'CANCELLED')
        return this.transition(order, CANCELLED, link.id);
    }
    if (
      link.status === 'PENDING' &&
      !order.paymentLinkId &&
      order.expiresAt > new Date()
    ) {
      return (
        (await this.orders
          .findOneAndUpdate(
            {
              _id: order._id,
              status: PENDING_PAYMENT,
              paymentLinkId: { $exists: false },
            },
            {
              $set: {
                paymentLinkId: link.id,
                checkoutUrl: `https://pay.payos.vn/web/${link.id}`,
              },
            },
            { returnDocument: 'after' },
          )
          .lean()
          .exec()) ??
        (await this.orders.findById(order._id).lean().orFail().exec())
      );
    }
    return order;
  }

  private confirmPayment(order: QuotaOrderEntity, link: PaymentLink) {
    if (link.amountPaid < order.totalAmount || link.amountRemaining !== 0) {
      throw new BadGatewayException(
        'payOS has not confirmed the full order amount.',
      );
    }
    return this.transition(order, PAID, link.id);
  }

  private transition(
    order: QuotaOrderEntity,
    status: QuotaOrderStatus,
    paymentLinkId?: string,
  ) {
    return this.identities.transact(async (session) => {
      const updated = await this.orders
        .findOneAndUpdate(
          { orderCode: order.orderCode, status: PENDING_PAYMENT },
          {
            $set: {
              status,
              ...(paymentLinkId && { paymentLinkId }),
              ...(status === PAID && { paidAt: new Date() }),
            },
            $unset: { checkoutUrl: 1 },
          },
          { session, returnDocument: 'after' },
        )
        .lean()
        .exec();
      if (!updated)
        return this.orders
          .findById(order._id)
          .session(session)
          .lean()
          .orFail()
          .exec();
      if (status === PAID) {
        const result = await this.identities.incrementAgentQuota(
          updated.userId,
          updated.quantity,
          session,
        );
        if (!result.matchedCount)
          throw new ConflictException('Quota order owner no longer exists.');
        await this.audit.append(
          {
            actorType: ActorType.MACHINE,
            actorId: 'payOS',
            action: 'AGENT_QUOTA_PURCHASED',
            targetId: updated.userId,
            metadata: {
              orderCode: updated.orderCode,
              quantity: updated.quantity,
              totalAmount: updated.totalAmount,
            },
          },
          session,
        );
      }
      return updated;
    });
  }
}
