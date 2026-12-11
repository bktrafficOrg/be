import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  ParseUUIDPipe,
  ServiceUnavailableException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Redis } from 'ioredis';
import { from, lastValueFrom } from 'rxjs';
import { applicationConfig } from '../../config/application.config.js';
import type { HumanRequest } from '../identity/guards/human-auth.guard.js';
import {
  CHECKOUT_IN_PROGRESS,
  CHECKOUT_LOCK_SECONDS,
} from './checkout.constants.js';

const subscriptionIdPipe = new ParseUUIDPipe({ version: '4' });
// Hold both keys while checkout verifies and, if needed, replaces the payOS order.
const ACQUIRE = `
if not redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2]) then return 0 end
if redis.call('SET', KEYS[2], ARGV[1], 'NX', 'EX', ARGV[2]) then return 1 end
redis.call('DEL', KEYS[1])
return 0
`;

const FINISH = `
for _, key in ipairs(KEYS) do
  if redis.call('GET', key) == ARGV[1] then redis.call('DEL', key) end
end
`;

@Injectable()
export class CheckoutIdempotencyInterceptor
  implements NestInterceptor, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(CheckoutIdempotencyInterceptor.name);
  private readonly redis: Redis;

  constructor(
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
  ) {
    const { url, timeoutMs } = config.redis;
    this.redis = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      connectTimeout: timeoutMs,
      commandTimeout: timeoutMs,
      maxRetriesPerRequest: 0,
    });
    this.redis.on('error', () => undefined);
  }

  onModuleInit() {
    return this.redis.connect().catch(() => undefined);
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  intercept(context: ExecutionContext, next: CallHandler<object>) {
    return from(this.checkout(context, next));
  }

  private async checkout(context: ExecutionContext, next: CallHandler<object>) {
    const request = context.switchToHttp().getRequest<HumanRequest>();
    const subscriptionId = await subscriptionIdPipe.transform(
      request.params.subscriptionId,
      { type: 'param' },
    );
    const header = request.headers['idempotency-key'];
    if (
      header !== undefined &&
      (typeof header !== 'string' ||
        !/^[\x21-\x2b\x2d-\x7e]{1,255}$/.test(header))
    ) {
      throw new BadRequestException('Invalid Idempotency-Key header');
    }
    const scope = `idemp:checkout:v2:{${request.user.userId}:${subscriptionId}}`;
    const key =
      header === undefined
        ? `${scope}:default`
        : `${scope}:key:${createHash('sha256').update(header).digest('hex')}`;
    const keys = [key, `${scope}:lock`];
    const owner = randomUUID();

    let acquired: unknown;
    try {
      acquired = await this.redis.eval(
        ACQUIRE,
        keys.length,
        ...keys,
        owner,
        CHECKOUT_LOCK_SECONDS,
      );
    } catch {
      this.logger.warn(
        `Could not acquire the Redis checkout lease (connection is ${this.redis.status}).`,
      );
      throw new ServiceUnavailableException(
        'Checkout idempotency is temporarily unavailable',
      );
    }
    if (acquired !== 1) {
      throw new ConflictException(CHECKOUT_IN_PROGRESS);
    }

    try {
      return await lastValueFrom(next.handle());
    } finally {
      try {
        await this.redis.eval(FINISH, keys.length, ...keys, owner);
      } catch {
        this.logger.warn('Could not finalize the Redis checkout lease.');
      }
    }
  }
}
