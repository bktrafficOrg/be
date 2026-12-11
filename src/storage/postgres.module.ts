import {
  Global,
  Inject,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { applicationConfig } from '../config/application.config.js';
import { PostgresStorage, postgresFor } from './postgres-storage.js';

@Global()
@Module({
  providers: [
    {
      provide: getConnectionToken(),
      inject: [applicationConfig.KEY],
      useFactory: async (config: ConfigType<typeof applicationConfig>) => {
        const storage = new PostgresStorage(config.postgres);
        try {
          await storage.initialize();
          storage.startRetention(config.forecast.retentionSeconds);
          return storage.modelConnection();
        } catch (error) {
          await storage.close();
          throw error;
        }
      },
    },
  ],
  exports: [getConnectionToken()],
})
export class PostgresModule implements OnApplicationShutdown {
  constructor(
    @Inject(getConnectionToken()) private readonly connection: Connection,
  ) {}

  async onApplicationShutdown() {
    // Test modules may replace the model connection.
    if (this.connection.readyState === 1)
      await postgresFor(this.connection).close();
  }
}
