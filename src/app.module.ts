import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PostgresModule } from './storage/postgres.module.js';
import { ControlPlaneModule } from './control-plane/control-plane.module.js';
import { applicationConfig } from './config/application.config.js';
import { TopologyModule } from './topology/topology.module.js';
import { MapModule } from './map/map.module.js';
import { ForecastModule } from './forecast/forecast.module.js';
import { TomtomModule } from './tomtom/tomtom.module.js';
import { VersionsModule } from './versions/versions.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [applicationConfig] }),
    PostgresModule,
    ControlPlaneModule,
    TopologyModule,
    MapModule,
    ForecastModule,
    TomtomModule,
    VersionsModule,
  ],
})
export class AppModule {}
