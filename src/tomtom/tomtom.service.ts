import {
  BadGatewayException,
  GatewayTimeoutException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { z } from 'zod';
import { applicationConfig } from '../config/application.config.js';

const flowSegmentSchema = z.object({
  flowSegmentData: z.object({
    freeFlowSpeed: z.number().positive().optional().catch(undefined),
    coordinates: z.object({
      coordinate: z
        .array(
          z.object({
            latitude: z.number().min(-90).max(90),
            longitude: z.number().min(-180).max(180),
          }),
        )
        .min(2),
    }),
  }),
});

const searchSchema = z.object({
  results: z.array(
    z.object({
      position: z.object({
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
      }),
    }),
  ),
});

@Injectable()
export class TomtomService {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  async snapToNearestRoad(
    lat: number,
    lng: number,
  ): Promise<{ path: [number, number][]; freeFlowSpeed?: number }> {
    const tomtom = this.config.tomtom;
    if (!tomtom) {
      throw new ServiceUnavailableException('TomTom is not configured.');
    }
    const url = new URL(tomtom.flowSegmentUrl);
    url.searchParams.set('point', `${lat},${lng}`);
    url.searchParams.set('key', tomtom.apiKey);
    url.searchParams.set('unit', 'kmph');

    const body = await this.getJson(
      url,
      tomtom.timeoutMs,
      'TomTom could not resolve the road segment.',
    );
    const result = flowSegmentSchema.safeParse(body);
    if (!result.success) {
      throw new BadGatewayException(
        'TomTom returned invalid road coordinates.',
      );
    }
    const { coordinates, freeFlowSpeed } = result.data.flowSegmentData;
    return {
      path: coordinates.coordinate.map(({ latitude, longitude }) => [
        latitude,
        longitude,
      ]),
      ...(freeFlowSpeed !== undefined && { freeFlowSpeed }),
    };
  }

  async searchPlace(query: string) {
    const tomtom = this.config.tomtom;
    if (!tomtom)
      throw new ServiceUnavailableException('TomTom is not configured.');

    const url = new URL(tomtom.searchUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(query)}.json`;
    url.searchParams.set('key', tomtom.apiKey);
    url.searchParams.set('limit', '1');

    const body = await this.getJson(
      url,
      tomtom.timeoutMs,
      'TomTom could not search for the place.',
    );
    const result = searchSchema.safeParse(body);
    if (!result.success)
      throw new BadGatewayException(
        'TomTom returned invalid place coordinates.',
      );
    const position = result.data.results[0]?.position;
    return {
      position: position ? { lat: position.lat, lng: position.lon } : null,
    };
  }

  private async getJson(
    url: URL,
    timeoutMs: number,
    failure: string,
  ): Promise<unknown> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(url, { signal, redirect: 'error' });
      if (response.ok) return await response.json();
      await response.body?.cancel();
    } catch {
      if (signal.aborted)
        throw new GatewayTimeoutException('TomTom request timed out.');
    }
    throw new BadGatewayException(failure);
  }
}
