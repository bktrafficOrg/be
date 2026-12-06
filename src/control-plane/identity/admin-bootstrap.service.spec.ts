import { verify } from 'argon2';
import { mongo, type Model } from 'mongoose';
import { parseApplicationConfig } from '../../config/application.config.js';
import { AdminBootstrapService } from './admin-bootstrap.service.js';
import { UserEntity, UserRole, UserStatus } from './entities/user.entity.js';

describe('AdminBootstrapService', () => {
  const email = 'admin@example.com';
  const password = 'initial password 1';
  const activeAdmin = { role: UserRole.ADMIN, status: UserStatus.ACTIVE };

  function setup(enabled = true) {
    const config = parseApplicationConfig(
      enabled
        ? {
            BKTRAFFIC_BOOTSTRAP_ADMIN_EMAIL: email,
            BKTRAFFIC_BOOTSTRAP_ADMIN_PASSWORD: password,
          }
        : {},
    );
    const lookup =
      vi.fn<() => Promise<Pick<UserEntity, 'role' | 'status'> | null>>();
    const users = {
      init: vi.fn().mockResolvedValue(undefined),
      findOne: vi.fn(() => ({
        read: () => ({ lean: () => ({ exec: lookup }) }),
      })),
      create: vi
        .fn<
          (
            user: Pick<UserEntity, '_id' | 'email' | 'passwordHash' | 'role'>,
          ) => Promise<void>
        >()
        .mockResolvedValue(undefined),
    };
    const service = new AdminBootstrapService(
      config,
      users as unknown as Model<UserEntity>,
    );
    return { service, users, lookup };
  }

  it('skips the database when bootstrap is disabled', async () => {
    const { service, users } = setup(false);
    await service.ensureAdmin();
    expect(users.init).not.toHaveBeenCalled();
    expect(users.findOne).not.toHaveBeenCalled();
    expect(users.create).not.toHaveBeenCalled();
  });

  it('creates a missing admin with a hashed password and can run again', async () => {
    const { service, users, lookup } = setup();
    lookup.mockResolvedValueOnce(null).mockResolvedValueOnce(activeAdmin);

    await service.ensureAdmin();
    await service.ensureAdmin();

    expect(users.init).toHaveBeenCalled();
    expect(users.findOne).toHaveBeenCalledWith(
      { email },
      { role: 1, status: 1 },
    );
    expect(users.create).toHaveBeenCalledTimes(1);
    const [created] = users.create.mock.calls[0];
    expect(created).toMatchObject({ email, role: UserRole.ADMIN });
    await expect(verify(created.passwordHash!, password)).resolves.toBe(true);
  });

  it.each([
    { role: UserRole.USER, status: UserStatus.ACTIVE },
    { role: UserRole.ADMIN, status: UserStatus.SUSPENDED },
  ])(
    'refuses to overwrite an existing $status $role account',
    async (account) => {
      const { service, users, lookup } = setup();
      lookup.mockResolvedValue(account);

      await expect(service.ensureAdmin()).rejects.toThrow(
        'not an active admin',
      );

      expect(users.create).not.toHaveBeenCalled();
    },
  );

  it('accepts an active admin inserted by another instance during startup', async () => {
    const { service, users, lookup } = setup();
    lookup.mockResolvedValueOnce(null).mockResolvedValueOnce(activeAdmin);
    users.create.mockRejectedValue(
      new mongo.MongoServerError({ code: 11000, message: 'Duplicate email' }),
    );

    await expect(service.ensureAdmin()).resolves.toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
