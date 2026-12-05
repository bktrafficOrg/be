import type { Model } from 'mongoose';
import type { NodeSubmissionEntity } from '../control-plane/submissions/entities/node-submission.entity.js';
import type { ForecastService } from '../forecast/forecast.service.js';
import type { NodeEntity } from '../topology/entities/node.entity.js';
import { MapService } from './map.service.js';

describe('MapService', () => {
  it('queries the resolved bucket and returns the aggregation rows', async () => {
    const targetTimestamp = new Date(300_000);
    const resolveTimeBucket = vi.fn().mockReturnValue({ targetTimestamp });
    const data = [{ nodeId: 'road', averageSpeed: 30, polyline: null }];
    const aggregate = vi.fn().mockReturnValue({ exec: async () => data });
    const service = new MapService(
      { resolveTimeBucket } as unknown as ForecastService,
      { aggregate } as unknown as Model<NodeSubmissionEntity>,
      { collection: { name: 'nodes' } } as Model<NodeEntity>,
    );
    await expect(service.getTrafficForecast(310_000)).resolves.toEqual({
      resolvedTimestamp: targetTimestamp,
      data,
    });
    expect(resolveTimeBucket).toHaveBeenCalledWith(310_000);
    expect(aggregate.mock.calls[0][0][0]).toEqual({
      $match: { timestamp: targetTimestamp },
    });
  });
});
