import { Inject, Injectable, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import nodemailer, { type Transporter } from 'nodemailer';
import { applicationConfig } from '../../config/application.config.js';
import type { EmailMessage } from './email-templates.js';

@Injectable()
export class MailService {
  private readonly transport?: Transporter;

  constructor(
    @Inject(applicationConfig.KEY) config: ConfigType<typeof applicationConfig>,
  ) {
    if (config.smtp) {
      const { url, from, fromName } = config.smtp;
      this.transport = nodemailer.createTransport(
        {
          url,
          requireTLS: true,
          connectionTimeout: 5_000,
          greetingTimeout: 5_000,
          socketTimeout: 10_000,
        },
        {
          from: fromName
            ? `"${fromName.replace(/["\\]/g, '\\$&')}" <${from}>`
            : from,
        },
      );
    }
  }

  get enabled() {
    return Boolean(this.transport);
  }

  async send(to: string, message: EmailMessage) {
    if (!this.transport) throw new Error('SMTP is unconfigured.');
    await this.transport.sendMail({ to, ...message });
  }
}

@Module({ providers: [MailService], exports: [MailService] })
export class MailModule {}
