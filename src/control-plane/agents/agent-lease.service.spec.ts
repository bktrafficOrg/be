import type { ExecutionContext } from '@nestjs/common';
import { parseApplicationConfig } from '../../config/application.config.js';
import type { AgentAuthService } from './agent-auth.service.js';
import { AgentLeaseService } from './agent-lease.service.js';
import { AgentLeaseMode, ApiKeyGuard } from './guards/api-key.guard.js';

const redis = vi.hoisted(() => ({ eval: vi.fn() }));
vi.mock('ioredis', () => ({ Redis: class { constructor() { return redis; } } }));

it('passes the candidate token and TTL to Redis and decodes a conflict', async () => {
  redis.eval.mockReset().mockResolvedValueOnce([1, 'new', 0]).mockResolvedValueOnce([0, '', 47])
    .mockResolvedValueOnce(1).mockResolvedValueOnce(0);
  const leases = new AgentLeaseService(parseApplicationConfig({}));
  await expect(leases.acquireOrRotate('agent', '', 'new')).resolves.toEqual({ granted: true, token: 'new' });
  await expect(leases.acquireOrRotate('agent', '', 'other')).resolves.toEqual({ granted: false, remainingTtl: 47 });
  await expect(leases.verifyOwner('agent', 'new')).resolves.toBe(true);
  await expect(leases.release('agent', 'other')).resolves.toBe(false);
  const key = 'agent:lease:agent';
  expect(redis.eval).toHaveBeenNthCalledWith(1, expect.stringContaining("'HSET'"), 1, key, '', 'new', 90);
  expect(redis.eval).toHaveBeenNthCalledWith(3, expect.stringContaining("redis.call('HMGET'"), 1, key, 'new');
  expect(redis.eval).toHaveBeenNthCalledWith(4, expect.stringContaining("redis.call('DEL'"), 1, key, 'other');
});

it('permits an empty token only on metadata and returns the remaining TTL on conflict', async () => {
  const auth = {
    authenticate: vi.fn().mockResolvedValue({ agentId: 'agent', apiKeyHash: 'hash', managedNodeIds: [] }),
    requireCurrentKey: vi.fn(),
    reportSchemaVersion: vi.fn(),
  };
  const rotate = vi.fn().mockResolvedValueOnce({ granted: true, token: 'issued' })
    .mockResolvedValueOnce({ granted: false, remainingTtl: 47 });
  const leases = { acquireOrRotate: rotate, verifyOwner: vi.fn().mockResolvedValue(false) };
  const guard = new ApiKeyGuard(auth as unknown as AgentAuthService, leases as unknown as AgentLeaseService, {
    checkMachine: vi.fn().mockResolvedValue(true),
  });
  const metadata = () => undefined;
  AgentLeaseMode('renew')(metadata);
  const response = { set: vi.fn() };
  const context = (instanceId: unknown, handler: () => void = metadata) => {
    const request = { headers: { 'x-api-key': 'secret', 'x-instance-id': instanceId } };
    return {
      request,
      execution: {
        getHandler: () => handler,
        switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      } as unknown as ExecutionContext,
    };
  };
  await expect(guard.canActivate(context('', () => undefined).execution)).rejects.toMatchObject({ status: 400 });
  for (const invalid of [['first', 'second'], ' ', 'x'.repeat(129)]) {
    await expect(guard.canActivate(context(invalid).execution)).rejects.toMatchObject({ status: 400 });
  }
  const bootstrap = context('');
  await expect(guard.canActivate(bootstrap.execution)).resolves.toBe(true);
  expect(bootstrap.request).toMatchObject({ leaseToken: 'issued' });
  expect(rotate).toHaveBeenCalledWith('agent', '', expect.stringMatching(/^[0-9a-f]{48}$/));
  const conflict = { status: 409, response: { code: 'AGENT_LEASE_CONFLICT' } };
  await expect(guard.canActivate(context('old').execution)).rejects.toMatchObject(conflict);
  expect(response.set).toHaveBeenCalledWith('Retry-After', '47');
  await expect(guard.canActivate(context('old', () => undefined).execution)).rejects.toMatchObject(conflict);
  expect(leases.verifyOwner).toHaveBeenCalledWith('agent', 'old');
});
