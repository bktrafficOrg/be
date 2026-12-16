import {
  Controller,
  Get,
  Header,
  Inject,
  Query,
  StandardSchemaValidationPipe,
  UsePipes,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { z } from 'zod';
import { trafficModelSchema, type TrafficModelId } from '../common/traffic-model.js';
import { uuid } from '../common/uuid.schema.js';
import { applicationConfig } from '../config/application.config.js';
import { TomtomService } from '../tomtom/tomtom.service.js';
import { MapService } from './map.service.js';
import { PlaceSuggestionsService } from './place-suggestions.service.js';

const timestampSchema = z
  .union([
    z
      .string()
      .regex(/^-?\d+$/)
      .transform(Number)
      .pipe(z.int()),
    z.iso.datetime({ offset: true }).transform(Date.parse),
  ])
  .optional();

const nodeIdsSchema = z
  .string()
  .transform((value) => value.split(','))
  .pipe(z.array(uuid).max(1000))
  .optional();

@Controller('map')
export class MapController {
  constructor(
    @Inject(MapService) private readonly mapService: MapService,
    @Inject(TomtomService) private readonly tomtom: TomtomService,
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  @Get('config')
  @Header('Cache-Control', 'no-store')
  getMapConfig() {
    return { cartoBasemapKey: this.config.cartoBasemapKey };
  }

  @Get('search')
  @Header('Cache-Control', 'no-store')
  @UsePipes(StandardSchemaValidationPipe)
  search(
    @Query('q', { schema: z.string().trim().min(1).max(200) }) query: string,
  ) {
    return this.tomtom.searchPlace(query);
  }

  @Get('now')
  @Header('Cache-Control', 'no-store')
  @UsePipes(StandardSchemaValidationPipe)
  getNow(
    @Query('nodeIds', { schema: nodeIdsSchema }) nodeIds?: string[],
    @Query('modelId', { schema: trafficModelSchema.optional() }) modelId?: TrafficModelId,
  ) {
    return this.mapService.getTrafficNow(nodeIds, Date.now(), modelId);
  }

  @Get('forecast')
  @UsePipes(StandardSchemaValidationPipe)
  getForecast(
    @Query('timestamp', { schema: timestampSchema }) timestamp?: number,
    @Query('nodeIds', { schema: nodeIdsSchema }) nodeIds?: string[],
    @Query('modelId', { schema: trafficModelSchema.optional() }) modelId?: TrafficModelId,
  ) {
    return this.mapService.getTrafficForecast(timestamp ?? Date.now(), nodeIds,
      ...(modelId ? [modelId] as const : []));
  }
}

const coordinate = (limit: number) =>
  z
    .string()
    .trim()
    .regex(/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i)
    .transform(Number)
    .pipe(z.number().min(-limit).max(limit));
export const coordinatesSchema = z.object({
  lat: coordinate(90),
  lng: coordinate(180),
});
export const suggestSchema = z
  .object({
    q: z.string().trim().min(1).max(200),
    ...coordinatesSchema.partial().shape,
  })
  .refine(({ lat, lng }) => (lat === undefined) === (lng === undefined));

@Controller('api')
export class PlaceSuggestionsController {
  constructor(
    @Inject(PlaceSuggestionsService)
    private readonly places: PlaceSuggestionsService,
  ) {}

  @Get(['locations/suggest', 'map/suggest'])
  @Header('Cache-Control', 'no-store')
  @UsePipes(StandardSchemaValidationPipe)
  suggest(
    @Query({ schema: suggestSchema })
    { q, lat, lng }: z.infer<typeof suggestSchema>,
  ) {
    return lat !== undefined && lng !== undefined
      ? this.places.suggest(q, { lat, lng })
      : this.places.suggest(q);
  }

  @Get('locations/reverse')
  @Header('Cache-Control', 'no-store')
  @UsePipes(StandardSchemaValidationPipe)
  reverse(
    @Query({ schema: coordinatesSchema })
    coordinates: z.infer<typeof coordinatesSchema>,
  ) {
    return this.places.reverse(coordinates);
  }
}
