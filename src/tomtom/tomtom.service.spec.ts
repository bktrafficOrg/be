import { parseApplicationConfig } from '../config/application.config.js';
import { TomtomService } from './tomtom.service.js';

describe('TomtomService', () => {
  const initial = parseApplicationConfig({
    TOMTOM_API_KEY: 'test-key',
    TOMTOM_FLOW_SEGMENT_URL: 'https://example.test/flow/json',
    TOMTOM_TIMEOUT_MS: '500',
  });
  const service = new TomtomService(initial);

  afterEach(() => vi.unstubAllGlobals());

  it('sends the point and returns the upstream geometry in latitude-longitude order', async () => {
    const upstream = vi.fn().mockResolvedValue(
      Response.json({
        flowSegmentData: {
          coordinates: {
            coordinate: [
              { latitude: 10.1, longitude: 106.1 },
              { latitude: 10.2, longitude: 106.2 },
            ],
          },
        },
      }),
    );
    vi.stubGlobal('fetch', upstream);
    await expect(service.snapToNearestRoad(10.1, 106.1)).resolves.toEqual([
      [10.1, 106.1],
      [10.2, 106.2],
    ]);
    expect(upstream).toHaveBeenCalledExactlyOnceWith(
      new URL('https://example.test/flow/json?point=10.1%2C106.1&key=test-key'),
      { redirect: 'error', signal: expect.any(AbortSignal) },
    );
  });

  it('fails without sending an upstream request if the key is missing', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const disabled = new TomtomService(parseApplicationConfig({}));
    await expect(disabled.snapToNearestRoad(0, 0)).rejects.toHaveProperty(
      'status',
      503,
    );
    await expect(disabled.searchPlace('Hà Nội')).rejects.toHaveProperty(
      'status',
      503,
    );
    expect(upstream).not.toHaveBeenCalled();
  });

  it('encodes a place query and returns only its first coordinates', async () => {
    const upstream = vi
      .fn()
      .mockResolvedValue(
        Response.json({
          results: [
            { position: { lat: 21.0285, lon: 105.8542 } },
            { position: { lat: 10.7769, lon: 106.7009 } },
          ],
        }),
      );
    vi.stubGlobal('fetch', upstream);
    await expect(service.searchPlace('Hà Nội / Hoàn Kiếm')).resolves.toEqual({
      position: { lat: 21.0285, lng: 105.8542 },
    });
    expect(upstream).toHaveBeenCalledExactlyOnceWith(
      new URL(
        'https://api.tomtom.com/search/2/search/H%C3%A0%20N%E1%BB%99i%20%2F%20Ho%C3%A0n%20Ki%E1%BA%BFm.json?key=test-key&limit=1',
      ),
      { redirect: 'error', signal: expect.any(AbortSignal) },
    );
  });

  it('distinguishes an empty place search from invalid coordinates', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ results: [] }))
        .mockResolvedValueOnce(
          Response.json({ results: [{ position: { lat: 100, lon: 0 } }] }),
        ),
    );
    await expect(service.searchPlace('Unknown')).resolves.toEqual({
      position: null,
    });
    await expect(service.searchPlace('Somewhere')).rejects.toHaveProperty(
      'status',
      502,
    );
  });

  it('rejects unusable upstream geometry', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({})));
    await expect(service.snapToNearestRoad(0, 0)).rejects.toHaveProperty(
      'status',
      502,
    );
  });

  it('returns a generic error for upstream rejection', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response('upstream private details', { status: 403 }),
        ),
    );
    await expect(service.snapToNearestRoad(0, 0)).rejects.toMatchObject({
      status: 502,
      message: 'TomTom could not resolve the road segment.',
    });
  });
});
