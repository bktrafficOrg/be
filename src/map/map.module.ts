import { RoadTrafficRepository } from './road-traffic.repository.js';
import { Module } from '@nestjs/common';
import { SubmissionsModule } from '../control-plane/submissions/submissions.module.js';
import { ForecastModule } from '../forecast/forecast.module.js';
import { TomtomModule } from '../tomtom/tomtom.module.js';
import { TopologyStorageModule } from '../topology/storage/topology-storage.module.js';
import { MapService } from './map.service.js';
import { MapController, PlaceSuggestionsController } from './map.controller.js';
import { PlaceSuggestionsService } from './place-suggestions.service.js';

@Module({
  imports: [
    ForecastModule,
    SubmissionsModule,
    TomtomModule,
    TopologyStorageModule,
  ],
  controllers: [MapController, PlaceSuggestionsController],
  providers: [RoadTrafficRepository, MapService, PlaceSuggestionsService],
})
export class MapModule {}
