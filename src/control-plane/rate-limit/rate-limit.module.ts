import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  ServiceUnavailableException,
  type ExecutionContext,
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
import type { Request } from 'express';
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

type RateLimitedRequest = Request & { agentId?: string };

function isMachineRequest(context: ExecutionContext, request: Request) {
  const mode: unknown = Reflect.getMetadata(MACHINE_API, context.getHandler());
  return mode === true ||
    (mode === 'optional' && request.headers['x-api-key'] !== undefined);
}

@Injectable()
export class ApiRateLimitGuard extends ThrottlerGuard {
  override canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Request>();
    // ApiKeyGuard runs the machine limiter after resolving the agent identity.
    return isMachineRequest(context, request)
      ? Promise.resolve(true)
      : super.canActivate(context);
  }

  checkMachine(context: ExecutionContext) {
    return super.canActivate(context);
  }
}

@Global()
@Module({
  providers: [ApiRateLimitGuard, { provide: APP_GUARD, useExisting: ApiRateLimitGuard }],
  exports: [ApiRateLimitGuard],
  imports: [
    ThrottlerModule.forRootAsync({
      imports: [RedisRateLimitModule],
      inject: [RedisRateLimitStorage, applicationConfig.KEY],
      useFactory: (
        storage: RedisRateLimitStorage,
        config: ConfigType<typeof applicationConfig>,
      ) => ({
        storage,
        throttlers: [{
          ttl: 60_000,
          limit: (context: ExecutionContext) => {
            const request = context.switchToHttp().getRequest<RateLimitedRequest>();
            return request.agentId !== undefined && isMachineRequest(context, request)
              ? config.agentRateLimitPerMinute
              : 120;
          },
        }],
        generateKey: (context, ip) => {
          const request = context.switchToHttp().getRequest<RateLimitedRequest>();
          if (isMachineRequest(context, request)) {
            return request.agentId === undefined
              ? `machines:ip:${ip}`
              : `machines:agent:${request.agentId}`;
          }
          return `${context.getClass().name}:${context.getHandler().name}:${ip}`;
        },
      }),
    }),
  ],
})
export class RateLimitModule {}
