import { Logger } from '@nestjs/common';
import type { Model } from 'mongoose';
import { afterEach, expect, it, vi } from 'vitest';
import { parseApplicationConfig } from '../../config/application.config.js';
import { postgresFor } from '../../storage/postgres-storage.js';
import type { AgentRepository } from '../agents/agent.repository.js';
import type { AuditService } from '../audit/audit.service.js';
import type { IdentityRepository } from '../identity/identity.repository.js';
import type { UsersService } from '../identity/users.service.js';
import { BillingService } from './billing.service.js';
import type { PayosClient } from './payos.client.js';
import type { QuotaOrderEntity } from './quota-order.entity.js';

vi.mock('../../storage/postgres-storage.js', () => ({ postgresFor: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([true, false])(
  'cancels expired orders without a payment link on the first pass (payOS enabled: %s)',
  async (enabled) => {
    const query = vi.fn().mockResolvedValue([]);
    vi.mocked(postgresFor).mockReturnValue(
      { query } as unknown as ReturnType<typeof postgresFor>,
    );
    const find = vi.fn();
    const getLink = vi.fn();
    const cancelLink = vi.fn();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const service = new BillingService(
      { db: {}, find } as unknown as Model<QuotaOrderEntity>,
      {} as IdentityRepository,
      {} as UsersService,
      {} as AgentRepository,
      { enabled, getLink, cancelLink } as unknown as PayosClient,
      {} as AuditService,
      parseApplicationConfig({}),
    );

    await service.expireOrders();

    expect(query).toHaveBeenCalledTimes(enabled ? 2 : 1);
    const [cancelSql] = query.mock.calls[0];
    expect(cancelSql).toMatch(
      /SET status = 'CANCELLED', "nextReconcileAt" = NULL, "updatedAt" = now\(\)/,
    );
    expect(cancelSql).toMatch(/status = 'PENDING_PAYMENT'/);
    expect(cancelSql).toMatch(/"expiresAt" <= now\(\)/);
    expect(cancelSql).toMatch(/NULLIF\(btrim\("paymentLinkId"\), ''\) IS NULL/);
    if (enabled) {
      expect(query.mock.calls[1][0]).toMatch(
        /NULLIF\(btrim\("paymentLinkId"\), ''\) IS NOT NULL/,
      );
    }
    expect(find).not.toHaveBeenCalled();
    expect(getLink).not.toHaveBeenCalled();
    expect(cancelLink).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  },
);
