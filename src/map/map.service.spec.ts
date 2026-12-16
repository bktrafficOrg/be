import { parseApplicationConfig } from '../config/application.config.js';
import { ForecastService } from '../forecast/forecast.service.js';
import { MapService } from './map.service.js';
import type { RoadTrafficRepository } from './road-traffic.repository.js';

describe('MapService', () => {
  it('passes the normalized bucket and displayed nodes to the repository', async () => {
    const config = parseApplicationConfig({});
    const list = vi
      .fn()
      .mockResolvedValue([
        { _id: 'road', votes: [], names: [{ nodeName: 'North Road' }] },
      ]);
    const service = new MapService(
      new ForecastService(config),
      { list } as unknown as RoadTrafficRepository,
      config,
    );
    const result = await service.getTrafficForecast(310_000, ['road']);
    expect(result.resolvedTimestamp).toEqual(new Date(300_000));
    expect(result.data).toMatchObject([
      {
        nodeId: 'road',
        nodeName: 'North Road',
        level: 'no_data',
        speedKmh: null,
      },
    ]);
    expect(list).toHaveBeenCalledWith(new Date(300_000), ['road'], undefined, 'gcn-lstm-v2', 900_000);
  });
  it('selects the five-minute grid for V1 independently of the default grid', async () => {
    const config = parseApplicationConfig({ FORECAST_TIME_BUCKET_MS: '900000' });
    const list = vi.fn().mockResolvedValue([]);
    const service = new MapService(
      new ForecastService(config),
      { list } as unknown as RoadTrafficRepository,
      config,
    );
    await service.getTrafficForecast(300_000, ['road'], 'lstm-v1');
    expect(list).toHaveBeenCalledWith(new Date(300_000), ['road'], undefined, 'lstm-v1', 300_000);
  });

  it('uses only real observations from the current or immediately preceding bucket', async () => {
    const config = parseApplicationConfig({});
    const current = new Date('2026-12-10T03:15:00Z');
    const previous = new Date('2026-12-10T03:00:00Z');
    const list = vi.fn().mockResolvedValue([
      {
        _id: 'current',
        freeFlowSpeed: 40,
        names: [],
        observations: [
          { bucketStart: current, observedSpeed: 20 },
          { bucketStart: current, observedSpeed: 40 },
          { bucketStart: previous, observedSpeed: 10 },
        ],
      },
      {
        _id: 'fallback',
        names: [],
        observations: [{ bucketStart: previous, observedSpeed: 0 }],
      },
      { _id: 'missing', names: [], observations: [] },
    ]);
    const service = new MapService(
      new ForecastService(config),
      { list } as unknown as RoadTrafficRepository,
      config,
    );
    const response = await service.getTrafficNow(
      undefined,
      current.getTime() + 1000,
    );
    expect(response.type).toBe('real');
    expect(response.data).toMatchObject([
      {
        speedKmh: 30,
        speedRatio: 0.75,
        agentCount: 2,
        stale: false,
        bucketStart: current,
      },
      { speedKmh: 0, stale: true, bucketStart: previous, validUntil: current },
      { speedKmh: null, stale: false, bucketStart: null },
    ]);
    expect(list).toHaveBeenCalledWith(current, undefined, previous, 'gcn-lstm-v2', 900_000);
  });
  it('reads the most recent closed five-minute observation for V1', async () => {
    const config = parseApplicationConfig({});
    const list = vi.fn().mockResolvedValue([]);
    const service = new MapService(
      new ForecastService(config),
      { list } as unknown as RoadTrafficRepository,
      config,
    );
    const now = Date.parse('2026-12-10T03:17:00Z');
    await service.getTrafficNow(undefined, now, 'lstm-v1');
    expect(list).toHaveBeenCalledWith(
      new Date('2026-12-10T03:10:00Z'), undefined,
      new Date('2026-12-10T03:05:00Z'), 'lstm-v1', 300_000,
    );
  });

});
