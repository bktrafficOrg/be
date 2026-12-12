import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import type { ClientSession } from 'mongoose';
import type { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import { parseApplicationConfig } from '../../config/application.config.js';
import type { AuditService } from '../audit/audit.service.js';
import type { MailService } from '../notifications/mail.module.js';
import { WelcomeEmailService } from '../notifications/welcome-email.service.js';
import { AuthService } from './auth.service.js';
import {
  UserRole,
  UserStatus,
  type UserEntity,
} from './entities/user.entity.js';
import type { IdentityRepository } from './identity.repository.js';
import { UsersService } from './users.service.js';
import type { AgentLeaseService } from '../agents/agent-lease.service.js';

function setup() {
  const session = {} as ClientSession;
  let savedUser: UserEntity | undefined;
  let committed = false;
  const append = vi.fn();
  const send = vi.fn().mockImplementation(async () => {
    expect(committed).toBe(true);
  });
  const identities = {
    transact: async (operation: (value: ClientSession) => Promise<unknown>) => {
      committed = false;
      const result = await operation(session);
      committed = true;
      return result;
    },
    createUser: vi.fn(async (account: Partial<UserEntity>) => {
      savedUser = {
        _id: 'user-id',
        role: UserRole.USER,
        status: UserStatus.ACTIVE,
        authVersion: 0,
        agentQuota: 1,
        ...account,
      } as UserEntity;
      return savedUser;
    }),
    findByGoogleSubject: vi.fn(async () => savedUser),
    emailExists: vi.fn(async () => Boolean(savedUser)),
    findActiveUser: vi.fn(async () => savedUser),
    createRefreshSession: vi.fn(),
  };
  const repository = identities as unknown as IdentityRepository;
  const audit = { append } as unknown as AuditService;
  const welcome = new WelcomeEmailService(
    { enabled: true, send } as unknown as MailService,
    parseApplicationConfig({
      WELCOME_DASHBOARD_URL: 'https://traffic.example.com/console',
    }),
  );
  const users = new UsersService(
    {} as RegistrationRepository,
    repository,
    audit,
    new EventEmitter2(),
    welcome,
    {} as AgentLeaseService,
  );
  const auth = new AuthService(
    new JwtService({ secret: 'test-only' }),
    repository,
    audit,
    users,
  );
  return { auth, identities, send, users };
}

describe('new account provisioning', () => {
  it('starts with one slot and sends a single welcome email after password registration commits', async () => {
    const { users, send } = setup();
    send.mockImplementationOnce(() => new Promise<void>(() => {}));

    const profile = await users.registerUser({
      email: 'user@example.com',
      password: 'abc123',
    });
    expect(profile.agentQuota).toBe(1);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'user@example.com',
      expect.objectContaining({
        subject: 'Welcome to BKTraffic',
        html: expect.stringContaining('https://traffic.example.com/console'),
      }),
    );
  });

  it('starts with one slot on first Google login and keeps the existing quota on later logins', async () => {
    const { auth, identities, send } = setup();
    const identity = {
      email: 'google@example.com',
      subject: '1234',
      displayName: 'Alex <Test>',
    };
    await auth.loginWithGoogle(identity);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      identity.email,
      expect.objectContaining({
        html: expect.stringContaining('Alex &lt;Test&gt;'),
      }),
    );

    const existing = await identities.findActiveUser();
    if (!existing) throw new Error('Expected a registered user');
    existing.agentQuota = 7;
    await auth.loginWithGoogle(identity);
    expect(existing.agentQuota).toBe(7);
    expect(identities.createUser).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('finishes registration when SMTP rejects delivery', async () => {
    const { users, send } = setup();
    send.mockRejectedValueOnce(new Error('SMTP offline'));
    await expect(
      users.registerUser({ email: 'user@example.com', password: 'abc123' }),
    ).resolves.toMatchObject({ agentQuota: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
