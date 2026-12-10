import { NestFactory } from '@nestjs/core';
import type { ConfigType } from '@nestjs/config';
import { AppModule } from './app.module.js';
import { applicationConfig } from './config/application.config.js';
import { AdminBootstrapService } from './control-plane/identity/admin-bootstrap.service.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const { port } = app.get<ConfigType<typeof applicationConfig>>(
    applicationConfig.KEY,
  );

  app.enableShutdownHooks();
  await app.get(AdminBootstrapService).ensureAdmin();
  await app.listen(port);
}
await bootstrap();
