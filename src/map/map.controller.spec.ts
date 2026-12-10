import { StandardSchemaValidationPipe } from '@nestjs/common';
import {
  MapController,
  PlaceSuggestionsController,
  coordinatesSchema,
  suggestSchema,
} from './map.controller.js';
import type { PlaceSuggestionsService } from './place-suggestions.service.js';
import type { MapService } from './map.service.js';
import { parseApplicationConfig } from '../config/application.config.js';
import type { TomtomService } from '../tomtom/tomtom.service.js';

describe('MapController', () => {
  it('preserves an explicit epoch timestamp and uses now for an omitted timestamp', async () => {
    const getTrafficForecast = vi.fn();
    const controller = new MapController(
      { getTrafficForecast } as unknown as MapService,
      {} as TomtomService,
      parseApplicationConfig({}),
    );
    const current = vi.spyOn(Date, 'now').mockReturnValue(20_000);
    try {
      await controller.getForecast(0);
      await controller.getForecast();
      expect(getTrafficForecast.mock.calls).toEqual([
        [0, undefined],
        [20_000, undefined],
      ]);
    } finally {
      current.mockRestore();
    }
  });
});

describe('PlaceSuggestionsController', () => {
  const pipe = new StandardSchemaValidationPipe();

  it('normalizes valid suggestion parameters and returns compact results', async () => {
    const results = [
      { id: '10,106:place', label: 'Place', subLabel: 'District 1' },
    ];
    const suggest = vi.fn().mockResolvedValue(results);
    const controller = new PlaceSuggestionsController({
      suggest,
    } as unknown as PlaceSuggestionsService);
    await expect(
      controller.suggest(
        suggestSchema.parse({ q: ' cafe ', lat: '10.5', lng: '106.5' }),
      ),
    ).resolves.toEqual(results);
    expect(suggest).toHaveBeenCalledWith('cafe', { lat: 10.5, lng: 106.5 });
    await controller.suggest(suggestSchema.parse({ q: 'cafe' }));
    expect(suggest).toHaveBeenLastCalledWith('cafe');
  });

  it.each([
    {},
    { q: ' ' },
    { q: 'x'.repeat(201) },
    { q: 'cafe', lat: '10' },
    { q: 'cafe', lat: '10', lng: '181' },
  ])('rejects invalid suggestion arguments %j', async (query) => {
    await expect(
      pipe.transform(query, { type: 'query', schema: suggestSchema }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('passes numeric reverse coordinates and returns a nullable address', async () => {
    const reverse = vi
      .fn()
      .mockResolvedValueOnce({ address: 'District 1' })
      .mockResolvedValueOnce({ address: null });
    const controller = new PlaceSuggestionsController({
      reverse,
    } as unknown as PlaceSuggestionsService);
    const query = coordinatesSchema.parse({ lat: '10.5', lng: '106.5' });
    await expect(controller.reverse(query)).resolves.toEqual({
      address: 'District 1',
    });
    await expect(controller.reverse(query)).resolves.toEqual({ address: null });
    expect(reverse).toHaveBeenCalledWith({ lat: 10.5, lng: 106.5 });
  });

  it.each([
    {},
    { lat: '10' },
    { lat: '', lng: '106' },
    { lat: '91', lng: '106' },
    { lat: '10', lng: 'no' },
  ])('rejects invalid reverse coordinates %j', async (query) => {
    await expect(
      pipe.transform(query, { type: 'query', schema: coordinatesSchema }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
