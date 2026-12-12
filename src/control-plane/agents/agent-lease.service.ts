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

const ACQUIRE_OR_RENEW = `
local owner = redis.call('GET', KEYS[1])
if not owner or owner == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
  return 1
end
return 0
`;

const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export function parseInstanceId(value: unknown): string {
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

  acquireOrRenew(agentId: string, instanceId: string) {
    return this.redisOperation(async () => (await this.redis.eval(
      ACQUIRE_OR_RENEW, 1, `agent:lease:${agentId}`, instanceId, this.config.agentLeaseTtlSeconds,
    )) === 1);
  }

  release(agentId: string, instanceId: string) {
    return this.redisOperation(async () => (await this.redis.eval(
      RELEASE, 1, `agent:lease:${agentId}`, instanceId,
    )) === 1);
  }

  verifyOwner(agentId: string, instanceId: string) {
    return this.redisOperation(async () => (await this.redis.get(`agent:lease:${agentId}`)) === instanceId);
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
