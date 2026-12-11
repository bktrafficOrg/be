import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { z } from 'zod';
import { applicationConfig } from '../../config/application.config.js';

export const PLUS_PRICE_VND = 1000;

const paymentLinkId = z.string().regex(/^[a-f0-9]{32}$/i);
const webhook = z.object({
  data: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean(), z.null()]),
  ),
  signature: z.string().regex(/^[a-f0-9]{64}$/i),
});
const transaction = z.object({
  orderCode: z.int().positive(),
  amount: z.int().positive(),
  paymentLinkId,
  currency: z.literal('VND'),
  code: z.string(),
});
const linkDetails = z.object({
  id: paymentLinkId,
  orderCode: z.int().positive(),
  amount: z.int().positive(),
  amountPaid: z.int().nonnegative(),
  amountRemaining: z.int().nonnegative(),
  status: z.string(),
});
const createdLink = z.object({
  paymentLinkId,
  orderCode: z.int().positive(),
  amount: z.int().positive(),
  currency: z.literal('VND'),
});
const paymentResponse = z.object({
  code: z.string().regex(/^\d{2,6}$/),
  data: z.unknown().optional(),
});

function sign(
  fields: Record<string, string | number | boolean | null>,
  key: string,
) {
  const data = Object.keys(fields)
    .sort()
    .map((name) => {
      const value = fields[name];
      return `${name}=${value == null || value === 'null' || value === 'undefined' ? '' : value}`;
    })
    .join('&');
  return createHmac('sha256', key).update(data).digest();
}

@Injectable()
export class PayosClient {
  private readonly logger = new Logger(PayosClient.name);

  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  get enabled() {
    return Boolean(this.config.payos);
  }

  private get settings() {
    if (!this.config.payos)
      throw new ServiceUnavailableException('payOS is not configured.');
    return this.config.payos;
  }

  verifyWebhook(body: unknown) {
    const result = webhook.safeParse(body);
    if (!result.success)
      throw new BadRequestException('Invalid payOS webhook.');
    const { data, signature } = result.data;
    const expected = sign(data, this.settings.checksumKey);
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
      throw new UnauthorizedException('Invalid payOS signature.');
    }
    const parsed = transaction.safeParse(data);
    if (!parsed.success)
      throw new BadRequestException('Invalid payOS transaction.');
    return parsed.data;
  }

  async createLink(orderCode: number, expiresAt: Date) {
    const { cancelUrl, returnUrl, checksumKey } = this.settings;
    const fields = {
      orderCode,
      amount: PLUS_PRICE_VND,
      description: 'BKTRAFFIC',
      cancelUrl,
      returnUrl,
    };
    return this.request('', createdLink, {
      method: 'POST',
      body: JSON.stringify({
        ...fields,
        expiredAt: Math.floor(expiresAt.getTime() / 1000),
        signature: sign(fields, checksumKey).toString('hex'),
      }),
    });
  }

  getLink(orderCode: number) {
    return this.request('/' + orderCode.toString(), linkDetails);
  }

  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    init?: RequestInit,
  ): Promise<T | null> {
    const { clientId, apiKey } = this.settings;
    const operation = init ? 'create payment link' : 'look up payment link';
    let failure = 'request failed before receiving a response';
    try {
      const response = await fetch(
        'https://api-merchant.payos.vn/v2/payment-requests' + path,
        {
          ...init,
          headers: {
            'x-client-id': clientId,
            'x-api-key': apiKey,
            'content-type': 'application/json',
          },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        },
      );
      if (!init && response.status === 404) return null;
      failure = `HTTP ${response.status}, invalid JSON or response envelope`;
      const envelope = paymentResponse.parse(await response.json());
      if (
        !init &&
        (response.ok || response.status === 400) &&
        envelope.code === '231'
      ) {
        return null;
      }
      failure = `HTTP ${response.status}, payOS code ${envelope.code}`;
      if (!response.ok || envelope.code !== '00')
        throw new Error('payOS request failed.');
      failure += ', invalid payment data';
      return schema.parse(envelope.data);
    } catch {
      this.logger.warn(`Could not ${operation} with payOS (${failure}).`);
      throw new BadGatewayException('Could not verify the payment with payOS.');
    }
  }
}
