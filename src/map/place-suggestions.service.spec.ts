import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import { parseApplicationConfig } from '../config/application.config.js';
import { TomtomService } from '../tomtom/tomtom.service.js';
import { PlaceSuggestionsService } from './place-suggestions.service.js';

const redis = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<string | null>>(),
  pttl: vi.fn<(key: string) => Promise<number>>(),
  set: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock('ioredis', () => ({
  Redis: class {
    get = redis.get;
    set = redis.set;
    pttl = redis.pttl;
  },
}));

describe('PlaceSuggestionsService', () => {
  beforeEach(() => redis.pttl.mockResolvedValue(300_000));

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('normalizes queries, coalesces requests and caches at most 10 compact results for 5 minutes', async () => {
    const stored = new Map<string, string>();
    redis.get.mockImplementation(async (key) => stored.get(key) ?? null);
    redis.set.mockImplementation(async (key, value) => {
      stored.set(String(key), String(value));
    });
    const upstream = vi.fn<(url: URL) => Promise<Response>>().mockResolvedValue(
      Response.json({
        results: Array.from({ length: 11 }, (_, index) => ({
          id: `provider:${index}`,
          address: { freeformAddress: 'District 1' },
          poi: { name: `Place ${index}` },
          position: { lat: 10 + index / 100, lon: 106 },
        })),
      }),
    );
    vi.stubGlobal('fetch', upstream);
    const config = parseApplicationConfig({
      TOMTOM_API_KEY: 'test-key',
      TOMTOM_FLOW_SEGMENT_URL: 'https://api.tomtom.com/traffic/example',
      TOMTOM_TIMEOUT_MS: '1000',
    });
    const service = new PlaceSuggestionsService(
      config,
      new TomtomService(config),
    );

    const results = await Promise.all([
      service.suggest('  Saigon '),
      service.suggest('saigon'),
    ]);
    expect(results[0]).toHaveLength(10);
    expect(results[0]?.[0]).toEqual({
      id: '10,106:provider:0',
      label: 'Place 0',
      subLabel: 'District 1',
    });
    expect(results[1]).toBe(results[0]);
    expect(await service.suggest('SAIGON')).toEqual(results[0]);
    expect(upstream).toHaveBeenCalledTimes(1);
    const url = upstream.mock.calls[0]?.[0];
    expect(url?.pathname).toContain('/saigon.json');
    expect(url?.searchParams.get('typeahead')).toBe('true');
    expect(url?.searchParams.get('limit')).toBe('10');
    expect(redis.set).toHaveBeenCalledWith(
      expect.any(String),
      JSON.stringify(results[0]),
      'EX',
      300,
    );
  });

  it('caches reverse geocoding by rounded coordinates and separates location-biased suggestions', async () => {
    const stored = new Map<string, string>();
    redis.get.mockImplementation(async (key) => stored.get(key) ?? null);
    redis.set.mockImplementation(async (key, value) => {
      stored.set(String(key), String(value));
    });
    const upstream = vi
      .fn<(url: URL) => Promise<Response>>()
      .mockResolvedValueOnce(
        Response.json({
          addresses: [{ address: { freeformAddress: 'District 1' } }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ results: [] }));
    vi.stubGlobal('fetch', upstream);
    const config = parseApplicationConfig({
      TOMTOM_API_KEY: 'test-key',
      TOMTOM_FLOW_SEGMENT_URL: 'https://api.tomtom.com/traffic/example',
      TOMTOM_TIMEOUT_MS: '1000',
    });
    const service = new PlaceSuggestionsService(
      config,
      new TomtomService(config),
    );
    const first = await service.reverse({ lat: 10.123411, lng: 106.123422 });
    expect(first).toEqual({ address: 'District 1' });
    expect(await service.reverse({ lat: 10.123423, lng: 106.123439 })).toEqual(
      first,
    );
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls[0]?.[0]?.pathname).toBe(
      '/search/2/reverseGeocode/10.1234,106.1234.json',
    );
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringContaining('map:reverse'),
      JSON.stringify(first),
      'EX',
      300,
    );

    await service.suggest('shop', { lat: 10.1234, lng: 106.1234 });
    expect(upstream.mock.calls[1]?.[0]?.searchParams.get('geobias')).toBe(
      'point:10.123,106.123',
    );
  });

  it('continues to the provider if Redis is unavailable', async () => {
    redis.get.mockRejectedValue(new Error('offline'));
    redis.set.mockRejectedValue(new Error('offline'));
    const suggestPlaces = vi.fn().mockResolvedValue([]);
    const service = new PlaceSuggestionsService(parseApplicationConfig({}), {
      suggestPlaces,
    } as unknown as TomtomService);
    await expect(service.suggest('Saigon')).resolves.toEqual([]);
    expect(suggestPlaces).toHaveBeenCalledWith('saigon');
  });

  it('serves cached suggestions and addresses during a Redis outage', async () => {
    redis.get.mockResolvedValue(null);
    redis.set.mockResolvedValue('OK');
    const suggestPlaces = vi
      .fn()
      .mockResolvedValue([{ id: 'a', label: 'Cafe', subLabel: '' }]);
    const reverseGeocode = vi
      .fn()
      .mockResolvedValue({ address: 'Main Street' });
    const service = new PlaceSuggestionsService(parseApplicationConfig({}), {
      suggestPlaces,
      reverseGeocode,
    } as unknown as TomtomService);
    const coordinates = { lat: 10.123456, lng: 106.123456 };
    const results = await service.suggest('cafe');
    const address = await service.reverse(coordinates);

    redis.get.mockRejectedValue(new Error('Redis offline'));
    expect(await service.suggest(' CAFE ')).toEqual(results);
    expect(await service.reverse(coordinates)).toEqual(address);
    expect(suggestPlaces).toHaveBeenCalledTimes(1);
    expect(reverseGeocode).toHaveBeenCalledTimes(1);

    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(Date.now() + 300_001);
    await service.reverse(coordinates);
    expect(reverseGeocode).toHaveBeenCalledTimes(2);
  });

  it('warns and returns a nullable address when reverse geocoding fails', async () => {
    redis.get.mockResolvedValue(null);
    const log = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const reverseGeocode = vi
      .fn()
      .mockRejectedValue(new Error('upstream timeout'));
    const service = new PlaceSuggestionsService(parseApplicationConfig({}), {
      reverseGeocode,
    } as unknown as TomtomService);
    await expect(
      service.reverse({ lat: 10.123456, lng: 106.123456 }),
    ).resolves.toEqual({ address: null });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('10.1235, 106.1235: upstream timeout'),
    );
    expect(redis.set).not.toHaveBeenCalled();
  });
});
