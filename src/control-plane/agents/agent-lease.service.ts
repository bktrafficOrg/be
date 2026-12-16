import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Redis } from 'ioredis';
import { applicationConfig } from '../../config/application.config.js';

const ACQUIRE_OR_ROTATE = `
local kind = redis.call('TYPE', KEYS[1]).ok
local function rotate(previous)
  redis.call('HSET', KEYS[1], 'curr', ARGV[2], 'prev', previous)
  redis.call('EXPIRE', KEYS[1], ARGV[3])
  return {1, ARGV[2], 0}
end
if kind == 'none' then return rotate('') end
if kind == 'hash' and ARGV[1] ~= '' then
  local tokens = redis.call('HMGET', KEYS[1], 'curr', 'prev')
  if ARGV[1] == tokens[1] then return rotate(tokens[1]) end
  if ARGV[1] == tokens[2] then return rotate('') end
end
return {0, '', redis.call('TTL', KEYS[1])}
`;

const CHECK_TOKEN = `
if ARGV[1] == '' or redis.call('TYPE', KEYS[1]).ok ~= 'hash' then return 0 end
local tokens = redis.call('HMGET', KEYS[1], 'curr', 'prev')
if ARGV[1] ~= tokens[1] and ARGV[1] ~= tokens[2] then return 0 end
`;
const VERIFY = CHECK_TOKEN + 'return 1';
const RELEASE = CHECK_TOKEN + "return redis.call('DEL', KEYS[1])";

export function parseInstanceId(value: unknown, allowEmpty = false): string {
  if (allowEmpty && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    throw new BadRequestException('x-instance-id must contain one non-empty value of at most 128 characters.');
  }
  return value;
}

export function agentLeaseConflict() {
  return new ConflictException({
    code: 'AGENT_LEASE_CONFLICT',
    message: 'This Agent has no active lease for this instance. Sync metadata to acquire the lease.',
  });
}

@Injectable()
export class AgentLeaseService implements OnModuleInit, OnModuleDestroy {
  private readonly redis: Redis;
  private readonly logger = new Logger(AgentLeaseService.name);

  constructor(
    @Inject(applicationConfig.KEY) private readonly config: ConfigType<typeof applicationConfig>,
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
    this.redis.once('error', () => this.logger.warn('Redis Agent leases are temporarily unavailable.'));
    return this.redis.connect().catch(() => undefined);
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  get ttlSeconds() {
    return this.config.agentLeaseTtlSeconds;
  }

  acquireOrRotate(agentId: string, incomingToken: string, newToken: string) {
    return this.redisOperation(async () => {
      const [granted, token, remainingTtl] = await this.redis.eval(
        ACQUIRE_OR_ROTATE, 1, `agent:lease:${agentId}`, incomingToken, newToken, this.ttlSeconds,
      ) as [number, string, number];
      return granted === 1
        ? { granted: true as const, token }
        : { granted: false as const, remainingTtl: remainingTtl < 0 ? this.ttlSeconds : remainingTtl };
    });
  }

  release(agentId: string, instanceId: string) {
    return this.redisOperation(async () => (await this.redis.eval(
      RELEASE, 1, `agent:lease:${agentId}`, instanceId,
    )) === 1);
  }

  verifyOwner(agentId: string, instanceId: string) {
    return this.redisOperation(async () => (await this.redis.eval(
      VERIFY, 1, `agent:lease:${agentId}`, instanceId,
    )) === 1);
  }

  async forceRelease(agentId: string) {
    try {
      await this.redis.del(`agent:lease:${agentId}`);
    } catch {
      // The database change has already committed. Redis still expires the lease.
      this.logger.warn(`Could not clear the lease for Agent ${agentId}. The lease will expire.`);
    }
  }

  private async redisOperation<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch {
      throw new ServiceUnavailableException('Agent lease storage is unavailable.');
    }
  }
}
