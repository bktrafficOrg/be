import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { SubmissionsModule } from '../control-plane/submissions/submissions.module.js';
import { ForecastModule } from '../forecast/forecast.module.js';
import { TomtomModule } from '../tomtom/tomtom.module.js';
import { NodeEntity, NodeSchema } from '../topology/entities/node.entity.js';
import { MapService } from './map.service.js';
import { MapController } from './map.controller.js';

@Module({
  imports: [
    ForecastModule,
    SubmissionsModule,
    TomtomModule,
    MongooseModule.forFeature([{ name: NodeEntity.name, schema: NodeSchema }]),
  ],
  controllers: [MapController],
  providers: [MapService],
})
export class MapModule {}
