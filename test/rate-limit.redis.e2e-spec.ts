import { randomUUID } from 'node:crypto';
import { parseApplicationConfig } from '../src/config/application.config.js';
import { RedisRateLimitStorage } from '../src/control-plane/rate-limit/rate-limit.module.js';
import { AgentLeaseService } from '../src/control-plane/agents/agent-lease.service.js';

const url = process.env.BKTRAFFIC_TEST_REDIS_URL;

describe.runIf(Boolean(url))('Redis rate limiting', () => {
  it('shares one expiring IP budget across server instances', async () => {
    const config = parseApplicationConfig({ REDIS_URL: url });
    const instances = [
      new RedisRateLimitStorage(config),
      new RedisRateLimitStorage(config),
    ];
    const key = `test:${randomUUID()}`;
    try {
      await Promise.all(instances.map((instance) => instance.onModuleInit()));
      const requests = await Promise.all(
        Array.from({ length: 11 }, (_, index) =>
          instances[index % 2].increment(key, 60_000, 10),
        ),
      );
      expect(requests.filter((result) => result.isBlocked)).toEqual([
        {
          isBlocked: true,
          totalHits: 11,
          timeToExpire: 60,
          timeToBlockExpire: 60,
        },
      ]);
    } finally {
      for (const instance of instances) instance.onModuleDestroy();
    }
  });
});

describe.runIf(Boolean(url))('Redis Agent lease', () => {
  it('grants a single owner between servers and permits takeover on release or expiry', async () => {
    const config = parseApplicationConfig({ REDIS_URL: url, AGENT_LEASE_TTL_SECONDS: '1' });
    const first = new AgentLeaseService(config);
    const second = new AgentLeaseService(config);
    const agentId = randomUUID();
    try {
      await Promise.all([first.onModuleInit(), second.onModuleInit()]);
      const results = await Promise.all([
        first.acquireOrRenew(agentId, 'first'),
        second.acquireOrRenew(agentId, 'second'),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const [owner, other] = results[0] ? ['first', 'second'] : ['second', 'first'];
      await expect(second.acquireOrRenew(agentId, owner)).resolves.toBe(true);
      await expect(first.release(agentId, other)).resolves.toBe(false);
      await expect(first.verifyOwner(agentId, owner)).resolves.toBe(true);
      await expect(first.release(agentId, owner)).resolves.toBe(true);
      await expect(second.acquireOrRenew(agentId, other)).resolves.toBe(true);
      await vi.waitFor(async () => {
        await expect(first.acquireOrRenew(agentId, owner)).resolves.toBe(true);
      }, { timeout: 2000 });
      await second.forceRelease(agentId);
      await expect(first.verifyOwner(agentId, owner)).resolves.toBe(false);
    } finally {
      await first.forceRelease(agentId);
      first.onModuleDestroy();
      second.onModuleDestroy();
    }
  });
});
