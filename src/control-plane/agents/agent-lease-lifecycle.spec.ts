import { EventEmitter2 } from '@nestjs/event-emitter';
import { parseApplicationConfig } from '../../config/application.config.js';
import { UserRole, UserStatus } from '../identity/entities/user.entity.js';
import { USER_SUSPENDED } from '../identity/user-suspended.event.js';
import { UsersService } from '../identity/users.service.js';
import { AgentService } from './agent.service.js';

it('clears leases after rotation and owner revocation have committed', async () => {
  const actor = { userId: 'admin', email: 'admin@example.com', role: UserRole.ADMIN, authVersion: 0 };
  const events = new EventEmitter2();
  const committed = vi.fn();
  const graph = {
    async mutateGraph<T>(operation: (session: object) => Promise<T>) {
      const value = await operation({});
      committed();
      return value;
    },
  };
  const audit = { append: vi.fn() };
  const leases = { forceRelease: vi.fn() };
  const identities = {
    findActiveUser: vi.fn().mockResolvedValue({ _id: 'admin', role: UserRole.ADMIN, authVersion: 0 }),
    setUserStatus: vi.fn().mockResolvedValue({ status: UserStatus.ACTIVE }),
  };
  const users = new UsersService(graph as never, identities as never, audit as never, events, {} as never, leases as never);
  const repository = {
    replaceKey: vi.fn().mockResolvedValue(true),
    revokeOwnedAgents: vi.fn().mockResolvedValue(['first', 'second']),
  };
  const agents = new AgentService(
    parseApplicationConfig({}), {} as never, graph as never, repository as never,
    identities as never, users, audit as never, {} as never, {} as never, leases as never,
  );
  events.on(USER_SUSPENDED, (event) => agents.revokeAgents(event));
  await agents.rotateKey('first', actor);
  expect(leases.forceRelease).toHaveBeenCalledExactlyOnceWith('first');
  expect(committed.mock.invocationCallOrder[0]).toBeLessThan(leases.forceRelease.mock.invocationCallOrder[0]);

  leases.forceRelease.mockClear();
  await users.updateUserStatus(actor, 'owner', UserStatus.SUSPENDED);
  expect(leases.forceRelease.mock.calls).toEqual([['first'], ['second']]);
  expect(committed.mock.invocationCallOrder[1]).toBeLessThan(leases.forceRelease.mock.invocationCallOrder[0]);

  leases.forceRelease.mockClear();
  audit.append.mockRejectedValueOnce(new Error('failed audit'));
  await expect(agents.rotateKey('first', actor)).rejects.toThrow('failed audit');
  expect(leases.forceRelease).not.toHaveBeenCalled();
});
