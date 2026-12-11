import { BadGatewayException, Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseApplicationConfig } from '../../config/application.config.js';
import { PayosClient } from './payos.client.js';

const client = new PayosClient(
  parseApplicationConfig({
    PAYOS_CLIENT_ID: 'test-client',
    PAYOS_API_KEY: 'test-api-key',
    PAYOS_CHECKSUM_KEY: 'test-checksum',
    PAYOS_RETURN_URL: 'https://example.test/billing',
    PAYOS_CANCEL_URL: 'https://example.test/billing',
  }),
);

describe('PayosClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    [200, '101'],
    [400, '101'],
    [200, '231'],
    [400, '231'],
  ])(
    'handles a missing order returned as HTTP %s with code %s',
    async (status, code) => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(Response.json({ code, data: null }, { status })),
      );

      await expect(client.getLink(123)).resolves.toBeNull();
    },
  );

  it('logs a rejected creation without logging the provider payload', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { code: '01', desc: 'private provider details' },
            { status: 401 },
          ),
        ),
    );

    await expect(client.createLink(123, new Date())).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(warn).toHaveBeenCalledWith(
      'Could not create payment link with payOS (HTTP 401, payOS code 01).',
    );
  });
});
