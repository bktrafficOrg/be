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
const RESPONSE_SECONDS = 24 * 60 * 60;
const PROCESSING = 'PROCESSING';

// The subscription lock also serializes callers using different replay keys.
const ACQUIRE = `
local cached = redis.call('GET', KEYS[1])
if cached then return cached end
if not redis.call('SET', KEYS[2], ARGV[1], 'NX', 'EX', ARGV[2]) then
  return 'PROCESSING'
end
redis.call('SET', KEYS[1], 'PROCESSING', 'NX', 'EX', ARGV[2])
return nil
`;

const FINISH = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return end
if ARGV[2] ~= '' then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
else
  redis.call('DEL', KEYS[1])
end
redis.call('DEL', KEYS[2])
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
    const scope = `idemp:checkout:${request.user.userId}:${subscriptionId}`;
    const key =
      header === undefined
        ? scope
        : `${scope}:key:${createHash('sha256').update(header).digest('hex')}`;
    const keys = [key, `${scope}:lock`];
    const owner = randomUUID();

    let cached: string | null;
    try {
      cached = (await this.redis.eval(
        ACQUIRE,
        keys.length,
        ...keys,
        owner,
        CHECKOUT_LOCK_SECONDS,
      )) as string | null;
    } catch {
      this.logger.warn(
        `Could not acquire the Redis checkout lease (connection is ${this.redis.status}).`,
      );
      throw new ServiceUnavailableException(
        'Checkout idempotency is temporarily unavailable',
      );
    }
    if (cached === PROCESSING) {
      throw new ConflictException(CHECKOUT_IN_PROGRESS);
    }
    if (cached !== null) return JSON.parse(cached) as object;

    let serialized = '';
    try {
      const response = await lastValueFrom(next.handle());
      serialized = JSON.stringify(response);
      return response;
    } finally {
      try {
        await this.redis.eval(
          FINISH,
          keys.length,
          ...keys,
          owner,
          serialized,
          RESPONSE_SECONDS,
        );
      } catch {
        this.logger.warn('Could not finalize the Redis checkout lease.');
      }
    }
  }
}
