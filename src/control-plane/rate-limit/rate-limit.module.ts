import {
  Inject,
  Injectable,
  Logger,
  Module,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import {
  ThrottlerGuard,
  ThrottlerModule,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { Redis } from 'ioredis';
import { applicationConfig } from '../../config/application.config.js';
import { MACHINE_API } from './rate-limit.metadata.js';

const INCREMENT = `
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return { hits, redis.call('PTTL', KEYS[1]) }
`;

@Injectable()
export class RedisRateLimitStorage
  implements ThrottlerStorage, OnModuleInit, OnModuleDestroy
{
  private readonly redis: Redis;
  private readonly logger = new Logger(RedisRateLimitStorage.name);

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
  }

  onModuleInit() {
    this.redis.once('error', () =>
      this.logger.warn('Redis rate limiting is temporarily unavailable.'),
    );
    return this.redis.connect().catch(() => undefined);
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  async increment(key: string, ttl: number, limit: number) {
    try {
      const [totalHits, remainingMs] = (await this.redis.eval(
        INCREMENT,
        1,
        `bktraffic:rate-limit:${key}`,
        ttl,
      )) as [number, number];
      const timeToExpire = Math.ceil(remainingMs / 1000);
      const isBlocked = totalHits > limit;
      return {
        totalHits,
        isBlocked,
        timeToExpire,
        timeToBlockExpire: isBlocked ? timeToExpire : 0,
      };
    } catch {
      throw new ServiceUnavailableException('Rate limiter is unavailable.');
    }
  }
}

@Module({
  providers: [RedisRateLimitStorage],
  exports: [RedisRateLimitStorage],
})
class RedisRateLimitModule {}

@Module({
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  imports: [
    ThrottlerModule.forRootAsync({
      imports: [RedisRateLimitModule],
      inject: [RedisRateLimitStorage],
      useFactory: (storage: RedisRateLimitStorage) => ({
        storage,
        throttlers: [{ ttl: 60_000, limit: 120 }],
        generateKey: (context, ip) => {
          const group =
            Reflect.getMetadata(MACHINE_API, context.getHandler()) === true
              ? 'machines'
              : `${context.getClass().name}:${context.getHandler().name}`;
          return `${group}:${ip}`;
        },
      }),
    }),
  ],
})
export class RateLimitModule {}
