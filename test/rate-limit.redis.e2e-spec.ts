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
  it('rotates atomically across servers, recovers with prev, and expires', async () => {
    const config = parseApplicationConfig({ REDIS_URL: url, AGENT_LEASE_TTL_SECONDS: '2' });
    const first = new AgentLeaseService(config);
    const second = new AgentLeaseService(config);
    const agentId = randomUUID();
    try {
      await Promise.all([first.onModuleInit(), second.onModuleInit()]);
      const [one, two] = await Promise.all([
        first.acquireOrRotate(agentId, '', 'first'),
        second.acquireOrRotate(agentId, '', 'second'),
      ]);
      expect(Number(one.granted) + Number(two.granted)).toBe(1);
      const owner = one.granted ? one.token : two.granted ? two.token : '';
      const conflict = one.granted ? two : one;
      expect(conflict).toMatchObject({ granted: false, remainingTtl: expect.any(Number) });
      await expect(first.acquireOrRotate(agentId, owner, 'rotated')).resolves.toEqual({ granted: true, token: 'rotated' });
      await expect(second.verifyOwner(agentId, owner)).resolves.toBe(true);
      await expect(second.verifyOwner(agentId, 'rotated')).resolves.toBe(true);
      await expect(second.verifyOwner(agentId, '')).resolves.toBe(false);
      await expect(second.acquireOrRotate(agentId, owner, 'recovered')).resolves.toEqual({ granted: true, token: 'recovered' });
      await expect(first.verifyOwner(agentId, owner)).resolves.toBe(false);
      await expect(first.verifyOwner(agentId, 'rotated')).resolves.toBe(false);
      await expect(first.release(agentId, 'rotated')).resolves.toBe(false);
      await expect(first.acquireOrRotate(agentId, 'recovered', 'latest')).resolves.toMatchObject({ granted: true });
      await expect(second.release(agentId, 'recovered')).resolves.toBe(true);
      await expect(first.acquireOrRotate(agentId, '', 'after-release')).resolves.toMatchObject({ granted: true });
      await vi.waitFor(async () => {
        await expect(second.verifyOwner(agentId, 'after-release')).resolves.toBe(false);
      }, { timeout: 3000 });
      await expect(second.acquireOrRotate(agentId, '', 'after-expiry')).resolves.toMatchObject({ granted: true });
    } finally {
      await first.forceRelease(agentId);
      first.onModuleDestroy();
      second.onModuleDestroy();
    }
  });
});
