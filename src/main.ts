import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import type { ConfigType } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { applicationConfig } from './config/application.config.js';
import { AdminBootstrapService } from './control-plane/identity/admin-bootstrap.service.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const { port } = app.get<ConfigType<typeof applicationConfig>>(
    applicationConfig.KEY,
  );

  const publicDir = resolve(import.meta.dirname, '../public');
  const indexFile = resolve(publicDir, 'index.html');
  if (existsSync(indexFile)) {
    app.useStaticAssets(publicDir, { index: false });
    const express = app.getHttpAdapter().getInstance();
    express.get(
      [
        '/',
        /^\/admin\/?$/,
        /^\/(?:map|guide|about(?:-us)?|console(?:\/.*)?|auth(?:\/(?:login|register|forgot-password|reset-password))?)\/?$/,
      ],
      (_request, response) => response.sendFile(indexFile),
    );
  }

  app.enableShutdownHooks();
  await app.get(AdminBootstrapService).ensureAdmin();
  await app.listen(port);
}
await bootstrap();
