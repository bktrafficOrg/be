import { NestFactory } from '@nestjs/core';
import type { ConfigType } from '@nestjs/config';
import { AppModule } from './app.module.js';
import { applicationConfig } from './config/application.config.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const { port } = app.get<ConfigType<typeof applicationConfig>>(
    applicationConfig.KEY,
  );
  app.enableShutdownHooks();
  await app.listen(port);
}
await bootstrap();
