import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Redis } from 'ioredis';
import { applicationConfig } from '../../config/application.config.js';

@Injectable()
export class RedisCoverageCache implements OnModuleInit, OnModuleDestroy {
  private readonly redis: Redis;
  private readonly ttlSeconds: number;

  constructor(
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
  ) {
    const { url, ttlSeconds, timeoutMs } = config.redis;
    this.ttlSeconds = ttlSeconds;
    this.redis = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      connectTimeout: timeoutMs,
      commandTimeout: timeoutMs,
    });
  }

  onModuleInit() {
    this.redis.once('error', () => {
      new Logger(RedisCoverageCache.name).warn(
        'Redis coverage cache is temporarily unavailable.',
      );
    });
    void this.redis.connect().catch(() => undefined);
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  async get(key: string): Promise<string[][] | undefined> {
    try {
      const value = await this.redis.get(key);
      if (value) {
        const cellsByPath: unknown = JSON.parse(value);
        if (
          Array.isArray(cellsByPath) &&
          cellsByPath.length > 0 &&
          cellsByPath.every(
            (cells: unknown): cells is string[] =>
              Array.isArray(cells) &&
              cells.length > 0 &&
              cells.every((cell: unknown) => typeof cell === 'string'),
          )
        ) {
          return cellsByPath;
        }
      }
    } catch {
      // Coverage can be recalculated if Redis is unavailable.
    }
  }

  async set(key: string, cellsByPath: string[][]) {
    try {
      await this.redis.set(
        key,
        JSON.stringify(cellsByPath),
        'EX',
        this.ttlSeconds,
      );
    } catch {
      // The MongoDB registration is independent of the cache.
    }
  }
}
