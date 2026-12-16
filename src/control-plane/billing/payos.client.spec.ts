import { createHmac } from 'node:crypto';
import { BadGatewayException, Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseApplicationConfig } from '../../config/application.config.js';
import { PayosClient, PayosDuplicateOrderError } from './payos.client.js';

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

  it('verifies payment lookup signatures including nested transaction fields', async () => {
    const data = {
      id: '1234567890abcdef1234567890abcdef',
      orderCode: 123,
      amount: 3000,
      amountPaid: 3000,
      amountRemaining: 0,
      status: 'PAID',
      cancellationReason: null,
      transactions: [{ reference: 'ref', amount: 3000 }],
    };
    const fields = [
      'amount=3000',
      'amountPaid=3000',
      'amountRemaining=0',
      'cancellationReason=',
      `id=${data.id}`,
      'orderCode=123',
      'status=PAID',
      'transactions=[{"amount":3000,"reference":"ref"}]',
    ].join('&');
    const signature = createHmac('sha256', 'test-checksum')
      .update(fields)
      .digest('hex');
    const fetchPayos = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: '00', data, signature }))
      .mockResolvedValueOnce(
        Response.json({
          code: '00',
          data: { ...data, amountPaid: 2000 },
          signature,
        }),
      )
      .mockResolvedValueOnce(Response.json({ code: '00', data }));
    vi.stubGlobal('fetch', fetchPayos);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

    await expect(client.getLink(123)).resolves.toMatchObject({
      amountPaid: 3000,
      status: 'PAID',
    });
    await expect(client.getLink(123)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    await expect(client.getLink(123)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('logs the order code and provider description without logging the full payload', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            {
              code: '01',
              desc: 'Invalid request',
              data: 'private provider details',
            },
            { status: 401 },
          ),
        ),
    );

    await expect(
      client.createLink(123, 1000, new Date()),
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(warn).toHaveBeenCalledWith(
      'Could not create payment link for orderCode=123 with payOS (HTTP 401, payOS code 01, desc="Invalid request").',
    );
  });

  it('identifies a confirmed duplicate on create even when payOS returns HTTP 200', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const response = { code: '231', desc: 'Đơn hàng đã tồn tại' };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(response))
        .mockResolvedValueOnce(
          Response.json({ code: '231', desc: 'Đơn hàng không tồn tại' }),
        ),
    );

    await expect(
      client.createLink(123, 1000, new Date()),
    ).rejects.toBeInstanceOf(PayosDuplicateOrderError);
    expect(warn).toHaveBeenCalledWith(
      'Could not create payment link for orderCode=123 with payOS (HTTP 200, payOS code 231, desc="Đơn hàng đã tồn tại").',
    );
    await expect(
      client.createLink(456, 1000, new Date()),
    ).rejects.not.toBeInstanceOf(PayosDuplicateOrderError);
  });
});
