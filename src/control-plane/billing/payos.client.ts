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

const paymentLinkId = z.string().regex(/^[a-f0-9]{32}$/i);
const signatureHex = z.string().regex(/^[a-f0-9]{64}$/i);
const signatureFields = z.record(z.string(), z.json());
const webhook = z.object({
  data: signatureFields,
  signature: signatureHex,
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
  status: z.literal('PENDING'),
  checkoutUrl: z
    .url()
    .refine((value) => new URL(value).origin === 'https://pay.payos.vn'),
  paymentLinkId,
  orderCode: z.int().positive(),
  amount: z.int().positive(),
  currency: z.literal('VND'),
});
const paymentResponse = z.object({
  code: z.string().regex(/^\d{2,6}$/),
  desc: z.unknown().optional(),
  data: z.unknown().optional(),
  signature: z.unknown().optional(),
});

export class PayosDuplicateOrderError extends BadGatewayException {}

function fieldValue(value: z.infer<ReturnType<typeof z.json>>): string {
  if (value === null || value === 'null' || value === 'undefined') return '';
  if (Array.isArray(value)) {
    const sorted = value.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    });
    return JSON.stringify(sorted);
  }
  if (typeof value === 'object') return '[object Object]';
  return String(value);
}

function sign(fields: z.infer<typeof signatureFields>, key: string) {
  const data = Object.keys(fields)
    .sort()
    .map((name) => `${name}=${fieldValue(fields[name])}`)
    .join('&');
  return createHmac('sha256', key).update(data).digest();
}

function matchesSignature(
  fields: z.infer<typeof signatureFields>,
  signature: string,
  key: string,
) {
  return timingSafeEqual(sign(fields, key), Buffer.from(signature, 'hex'));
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
    if (!matchesSignature(data, signature, this.settings.checksumKey)) {
      throw new UnauthorizedException('Invalid payOS signature.');
    }
    const parsed = transaction.safeParse(data);
    if (!parsed.success)
      throw new BadRequestException('Invalid payOS transaction.');
    return parsed.data;
  }

  async createLink(orderCode: number, amount: number, expiresAt: Date) {
    const { cancelUrl, returnUrl, checksumKey } = this.settings;
    const fields = {
      orderCode,
      amount,
      description: 'BKTRAFFIC',
      cancelUrl: new URL('/console/billing', cancelUrl).href,
      returnUrl: new URL('/console/billing', returnUrl).href,
    };
    return this.request(
      '',
      createdLink,
      `create payment link for orderCode=${orderCode}`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...fields,
          expiredAt: Math.floor(expiresAt.getTime() / 1000),
          signature: sign(fields, checksumKey).toString('hex'),
        }),
      },
    );
  }

  getLink(order: number | string) {
    return this.request(
      '/' + order.toString(),
      linkDetails,
      'look up payment link',
    );
  }

  cancelLink(order: number | string, cancellationReason: string) {
    return this.request(
      `/${order}/cancel`,
      linkDetails,
      'cancel payment link',
      { method: 'POST', body: JSON.stringify({ cancellationReason }) },
    );
  }

  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    operation: string,
    init?: RequestInit,
  ): Promise<T | null> {
    const { clientId, apiKey, checksumKey } = this.settings;
    const canBeMissing = path !== '';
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
      if (canBeMissing && response.status === 404) return null;
      failure = `HTTP ${response.status}, invalid JSON or response envelope`;
      const envelope = paymentResponse.parse(await response.json());
      if (
        canBeMissing &&
        (response.ok || response.status === 400) &&
        ['101', '231'].includes(envelope.code)
      ) {
        return null;
      }
      failure = `HTTP ${response.status}, payOS code ${envelope.code}`;
      if (!response.ok || envelope.code !== '00') {
        const desc = typeof envelope.desc === 'string' ? envelope.desc : '';
        if (desc) failure += `, desc=${JSON.stringify(desc.slice(0, 300))}`;
        const normalized = desc
          .toLowerCase()
          .normalize('NFD')
          .replace(/\p{M}/gu, '')
          .replaceAll('đ', 'd');
        if (
          !canBeMissing &&
          (response.ok || response.status === 400 || response.status === 409) &&
          envelope.code === '231' &&
          /\b(?:da ton tai|bi trung|already exists?|already (?:been )?used|duplicate)\b/.test(
            normalized,
          )
        ) {
          throw new PayosDuplicateOrderError(
            'payOS order code already exists.',
          );
        }
        throw new Error('payOS request failed.');
      }
      failure += ', invalid response signature';
      const data = signatureFields.parse(envelope.data);
      const signature = signatureHex.parse(envelope.signature);
      if (!matchesSignature(data, signature, checksumKey))
        throw new Error('Invalid payOS response signature.');
      failure += ', invalid payment data';
      return schema.parse(data);
    } catch (error) {
      this.logger.warn(`Could not ${operation} with payOS (${failure}).`);
      if (error instanceof PayosDuplicateOrderError) throw error;
      throw new BadGatewayException('Could not verify the payment with payOS.');
    }
  }
}
