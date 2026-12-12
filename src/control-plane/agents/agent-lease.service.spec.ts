import type { ExecutionContext } from '@nestjs/common';
import { parseApplicationConfig } from '../../config/application.config.js';
import type { AgentAuthService } from './agent-auth.service.js';
import { AgentLeaseService } from './agent-lease.service.js';
import { AgentLeaseMode, ApiKeyGuard } from './guards/api-key.guard.js';

const redis = vi.hoisted(() => ({
  eval: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
}));
vi.mock('ioredis', () => ({ Redis: class { constructor() { return redis; } } }));

it('uses atomic Redis operations for acquire, renew and owner-only release', async () => {
  redis.eval.mockReset().mockResolvedValueOnce(1).mockResolvedValueOnce(1)
    .mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  const leases = new AgentLeaseService(parseApplicationConfig({}));
  await expect(leases.acquireOrRenew('agent', 'first')).resolves.toBe(true);
  await expect(leases.acquireOrRenew('agent', 'first')).resolves.toBe(true);
  await expect(leases.acquireOrRenew('agent', 'second')).resolves.toBe(false);
  await expect(leases.release('agent', 'second')).resolves.toBe(false);
  await expect(leases.release('agent', 'first')).resolves.toBe(true);
  const key = 'agent:lease:agent';
  expect(redis.eval).toHaveBeenNthCalledWith(1, expect.stringContaining("'EX'"), 1, key, 'first', 90);
  expect(redis.eval).toHaveBeenNthCalledWith(2, expect.stringContaining('owner == ARGV[1]'), 1, key, 'first', 90);
  expect(redis.eval).toHaveBeenNthCalledWith(4, expect.stringContaining("redis.call('DEL'"), 1, key, 'second');
  expect(redis.get).not.toHaveBeenCalled();
  expect(redis.del).not.toHaveBeenCalled();
});

it('returns 400 for a bad instance header and 409 when another instance owns the lease', async () => {
  const auth = {
    authenticate: vi.fn().mockResolvedValue({ agentId: 'agent', apiKeyHash: 'hash', managedNodeIds: [] }),
    requireCurrentKey: vi.fn(),
  };
  const leases = { acquireOrRenew: vi.fn().mockResolvedValue(false), verifyOwner: vi.fn().mockResolvedValue(false) };
  const guard = new ApiKeyGuard(auth as unknown as AgentAuthService, leases as unknown as AgentLeaseService);
  const handler = () => undefined;
  AgentLeaseMode('renew')(handler);
  const context = (instanceId: unknown, route: () => void = handler) => ({
    getHandler: () => route,
    switchToHttp: () => ({ getRequest: () => ({ headers: { 'x-api-key': 'secret', 'x-instance-id': instanceId } }) }),
  }) as unknown as ExecutionContext;
  for (const invalid of [undefined, ['first', 'second'], ' ', 'x'.repeat(129)]) {
    await expect(guard.canActivate(context(invalid))).rejects.toMatchObject({ status: 400 });
  }
  expect(auth.authenticate).not.toHaveBeenCalled();
  const conflict = { status: 409, response: { code: 'AGENT_LEASE_CONFLICT' } };
  await expect(guard.canActivate(context('second'))).rejects.toMatchObject(conflict);
  expect(leases.acquireOrRenew).toHaveBeenCalledWith('agent', 'second');
  await expect(guard.canActivate(context('second', () => undefined))).rejects.toMatchObject(conflict);
  expect(leases.verifyOwner).toHaveBeenCalledWith('agent', 'second');
});
