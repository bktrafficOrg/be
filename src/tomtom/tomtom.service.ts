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

const placeSchema = z.object({
  position: z.object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  }),
});
const searchSchema = z.object({ results: z.array(placeSchema) });
const suggestionSchema = placeSchema.extend({
  id: z.string().optional(),
  poi: z.object({ name: z.string().optional() }).optional(),
  address: z
    .object({
      freeformAddress: z.string().optional(),
      municipality: z.string().optional(),
      countrySubdivision: z.string().optional(),
      country: z.string().optional(),
    })
    .optional(),
});
export interface Coordinates {
  lat: number;
  lng: number;
}

export const reverseAddressSchema = z.object({
  address: z.string().nullable(),
});
const reverseResponseSchema = z.object({
  addresses: z.array(
    z.object({
      address: z.object({ freeformAddress: z.string().optional() }),
    }),
  ),
});

export const placeSuggestionSchema = z.object({
  id: z.string(),
  label: z.string(),
  subLabel: z.string(),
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
    const body = await this.fetchPlaces(query, 1);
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

  async suggestPlaces(query: string, near?: Coordinates) {
    const body = await this.fetchPlaces(query, 10, true, near);
    const result = z.object({ results: z.array(z.unknown()) }).safeParse(body);
    if (!result.success)
      throw new BadGatewayException(
        'TomTom returned invalid place suggestions.',
      );

    const suggestions = new Map<
      string,
      z.infer<typeof placeSuggestionSchema>
    >();
    for (const row of result.data.results.slice(0, 10)) {
      const place = suggestionSchema.safeParse(row);
      if (!place.success) continue;
      const { address, poi, position, id: providerId } = place.data;
      const formatted = address?.freeformAddress?.trim();
      const label = poi?.name?.trim() || formatted;
      if (!label) continue;
      const subLabel =
        formatted && formatted !== label
          ? formatted
          : [
              address?.municipality,
              address?.countrySubdivision,
              address?.country,
            ]
              .filter((part) => part && !label.includes(part))
              .filter((part, index, parts) => parts.indexOf(part) === index)
              .join(', ');
      // The coordinate prefix lets the UI resolve a selected place without another lookup.
      const id = `${position.lat},${position.lon}:${providerId ?? label}`;
      suggestions.set(id, { id, label, subLabel });
    }
    return [...suggestions.values()];
  }

  async reverseGeocode({ lat, lng }: Coordinates) {
    const tomtom = this.config.tomtom;
    if (!tomtom)
      throw new ServiceUnavailableException('TomTom is not configured.');

    const url = new URL(tomtom.reverseUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${lat},${lng}.json`;
    url.searchParams.set('key', tomtom.apiKey);
    const body = await this.getJson(
      url,
      tomtom.timeoutMs,
      'TomTom could not resolve the address.',
    );
    const result = reverseResponseSchema.safeParse(body);
    if (!result.success)
      throw new BadGatewayException('TomTom returned an invalid address.');
    return {
      address:
        result.data.addresses[0]?.address.freeformAddress?.trim() || null,
    };
  }

  private fetchPlaces(
    query: string,
    limit: number,
    typeahead = false,
    near?: Coordinates,
  ) {
    const tomtom = this.config.tomtom;
    if (!tomtom)
      throw new ServiceUnavailableException('TomTom is not configured.');

    const url = new URL(tomtom.searchUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(query)}.json`;
    url.searchParams.set('key', tomtom.apiKey);
    url.searchParams.set('limit', String(limit));
    if (typeahead) url.searchParams.set('typeahead', 'true');
    if (near) url.searchParams.set('geobias', `point:${near.lat},${near.lng}`);

    return this.getJson(
      url,
      tomtom.timeoutMs,
      'TomTom could not search for the place.',
    );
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
