import type { Model } from 'mongoose';
import { parseApplicationConfig } from '../config/application.config.js';
import type { NodeSubmissionEntity } from '../control-plane/submissions/entities/node-submission.entity.js';
import { ForecastService } from '../forecast/forecast.service.js';
import type { NodeEntity } from '../topology/entities/node.entity.js';
import { MapService } from './map.service.js';

describe('MapService', () => {
  it('queries the normalized bucket, matches displayed nodes, and breaks ties with _id', async () => {
    const config = parseApplicationConfig({});
    const aggregate = vi
      .fn()
      .mockReturnValue({ exec: async () => [{ _id: 'road', votes: [] }] });
    const service = new MapService(
      new ForecastService(config),
      {
        collection: { name: 'node_submissions' },
      } as Model<NodeSubmissionEntity>,
      { aggregate } as unknown as Model<NodeEntity>,
      config,
    );
    const result = await service.getTrafficForecast(310_000, ['road']);
    expect(result.resolvedTimestamp).toEqual(new Date(300_000));
    expect(result.data).toMatchObject([
      { nodeId: 'road', level: 'no_data', speedKmh: null },
    ]);
    expect(aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        { $match: { _id: { $in: ['road'] } } },
        {
          $lookup: expect.objectContaining({
            pipeline: expect.arrayContaining([
              {
                $match: {
                  timestamp: new Date(300_000),
                  speedRatio: { $gte: 0 },
                },
              },
              { $sort: { generatedAt: -1, _id: -1 } },
            ]),
          }),
        },
      ]),
    );
  });
});
