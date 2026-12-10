import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { applicationConfig } from '../config/application.config.js';
import {
  TomtomService,
  placeSuggestionSchema,
  reverseAddressSchema,
  type Coordinates,
} from '../tomtom/tomtom.service.js';

const suggestionsSchema = z.array(placeSuggestionSchema).max(10);
type Suggestions = z.infer<typeof suggestionsSchema>;
const ttlSeconds = 300;
const memoryLimit = 750;

@Injectable()
export class PlaceSuggestionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlaceSuggestionsService.name);
  private readonly redis: Redis;
  private readonly memory = new Map<
    string,
    { value: unknown; expiresAt: number }
  >();
  private readonly pending = new Map<string, Promise<Suggestions>>();
  private readonly pendingReverse = new Map<
    string,
    Promise<z.infer<typeof reverseAddressSchema>>
  >();

  constructor(
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
    @Inject(TomtomService) private readonly tomtom: TomtomService,
  ) {
    const { url, timeoutMs } = config.redis;
    this.redis = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: timeoutMs,
      commandTimeout: timeoutMs,
    });
  }

  onModuleInit() {
    this.redis.on('error', () => undefined);
    void this.redis.connect().catch(() => {
      this.logger.warn('Place suggestion cache is unavailable.');
    });
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  suggest(query: string, near?: Coordinates) {
    const normalized = query.trim().toLowerCase();
    // Three decimals (~110 m at the equator) improve cache hits for nearby suggestions.
    const bias = near && {
      lat: Number(near.lat.toFixed(3)),
      lng: Number(near.lng.toFixed(3)),
    };
    const key =
      'map:suggest:v2:' +
      createHash('sha256')
        .update(JSON.stringify([normalized, bias]))
        .digest('hex');
    const pending = this.pending.get(key);
    if (pending) return pending;
    const request = this.readOrFetch(key, suggestionsSchema, () =>
      bias
        ? this.tomtom.suggestPlaces(normalized, bias)
        : this.tomtom.suggestPlaces(normalized),
    ).finally(() => this.pending.delete(key));
    this.pending.set(key, request);
    return request;
  }

  reverse({ lat, lng }: Coordinates) {
    // Four decimals (~11 m at the equator) preserve street-level address accuracy.
    const rounded = {
      lat: Number(lat.toFixed(4)),
      lng: Number(lng.toFixed(4)),
    };
    const key =
      'map:reverse:v1:' +
      createHash('sha256')
        .update(`${rounded.lat.toFixed(4)},${rounded.lng.toFixed(4)}`)
        .digest('hex');
    const pending = this.pendingReverse.get(key);
    if (pending) return pending;
    const request = this.readOrFetch(key, reverseAddressSchema, () =>
      this.tomtom.reverseGeocode(rounded),
    )
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Reverse geocoding failed at ${rounded.lat.toFixed(4)}, ${rounded.lng.toFixed(4)}: ${message}`,
        );
        return { address: null };
      })
      .finally(() => this.pendingReverse.delete(key));
    this.pendingReverse.set(key, request);
    return request;
  }

  private async readOrFetch<T>(
    key: string,
    schema: z.ZodType<T>,
    fetchResult: () => Promise<T>,
  ) {
    let redisAvailable = true;
    try {
      const raw = await this.redis.get(key);
      if (raw) {
        const cached = schema.safeParse(JSON.parse(raw));
        if (cached.success) {
          // Mirror Redis hits without extending the lifetime of the Redis entry.
          const remaining = await this.redis.pttl(key).catch(() => 0);
          if (remaining > 0) this.remember(key, cached.data, remaining);
          return cached.data;
        }
      }
    } catch {
      redisAvailable = false;
      const entry = this.memory.get(key);
      if (entry) {
        this.memory.delete(key);
        if (entry.expiresAt > Date.now()) {
          const cached = schema.safeParse(entry.value);
          if (cached.success) {
            this.memory.set(key, entry);
            return cached.data;
          }
        }
      }
    }

    const result = await fetchResult();
    this.remember(key, result, ttlSeconds * 1000);
    if (redisAvailable) {
      await this.redis
        .set(key, JSON.stringify(result), 'EX', ttlSeconds)
        .catch(() => undefined);
    }
    return result;
  }

  private remember(key: string, value: unknown, ttlMs: number) {
    this.memory.delete(key);
    this.memory.set(key, { value, expiresAt: Date.now() + ttlMs });
    if (this.memory.size > memoryLimit) {
      const oldest = this.memory.keys().next();
      if (!oldest.done) this.memory.delete(oldest.value);
    }
  }
}
