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
import { uuid } from '../common/uuid.schema.js';
import { applicationConfig } from '../config/application.config.js';
import { TomtomService } from '../tomtom/tomtom.service.js';
import { MapService } from './map.service.js';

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
  getNow(@Query('nodeIds', { schema: nodeIdsSchema }) nodeIds?: string[]) {
    return this.mapService.getTrafficNow(nodeIds);
  }

  @Get('forecast')
  @UsePipes(StandardSchemaValidationPipe)
  getForecast(
    @Query('timestamp', { schema: timestampSchema }) timestamp?: number,
    @Query('nodeIds', { schema: nodeIdsSchema }) nodeIds?: string[],
  ) {
    return this.mapService.getTrafficForecast(timestamp ?? Date.now(), nodeIds);
  }
}
