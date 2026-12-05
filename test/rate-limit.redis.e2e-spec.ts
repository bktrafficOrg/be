import { randomUUID } from 'node:crypto';
import { parseApplicationConfig } from '../src/config/application.config.js';
import { RedisRateLimitStorage } from '../src/control-plane/rate-limit/rate-limit.module.js';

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
