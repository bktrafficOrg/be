import { Inject, Injectable, Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import {
  MongooseModule,
  type MongooseModuleOptions,
  type MongooseOptionsFactory,
} from '@nestjs/mongoose';
import { ControlPlaneModule } from './control-plane/control-plane.module.js';
import { applicationConfig } from './config/application.config.js';
import { TopologyModule } from './topology/topology.module.js';

@Injectable()
class MongoStorageConfig implements MongooseOptionsFactory {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  createMongooseOptions(): MongooseModuleOptions {
    const { uri, timeoutMs } = this.config.mongo;
    return {
      uri,
      serverSelectionTimeoutMS: timeoutMs,
      retryAttempts: 1,
      autoIndex: true,
      writeConcern: { w: 'majority' },
    };
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [applicationConfig] }),
    MongooseModule.forRootAsync({ useClass: MongoStorageConfig }),
    ControlPlaneModule,
    TopologyModule,
  ],
})
export class AppModule {}
