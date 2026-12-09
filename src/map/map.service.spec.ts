import type { Model } from 'mongoose';
import { parseApplicationConfig } from '../config/application.config.js';
import type { AgentEntity } from '../control-plane/agents/entities/agent.entity.js';
import type { NodeObservationEntity } from '../control-plane/submissions/entities/node-observation.entity.js';
import type { NodeSubmissionEntity } from '../control-plane/submissions/entities/node-submission.entity.js';
import { ForecastService } from '../forecast/forecast.service.js';
import type { NodeEntity } from '../topology/entities/node.entity.js';
import { MapService } from './map.service.js';

describe('MapService', () => {
  it('queries the normalized bucket, matches displayed nodes, and breaks ties with _id', async () => {
    const config = parseApplicationConfig({});
    const aggregate = vi.fn().mockReturnValue({
      exec: async () => [
        { _id: 'road', votes: [], names: [{ nodeName: 'North Road' }] },
      ],
    });
    const service = new MapService(
      new ForecastService(config),
      {
        collection: { name: 'node_submissions' },
      } as Model<NodeSubmissionEntity>,
      { aggregate } as unknown as Model<NodeEntity>,
      config,
      { collection: { name: 'agents' } } as Model<AgentEntity>,
      {
        collection: { name: 'node_observations' },
      } as Model<NodeObservationEntity>,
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
  it('uses only real observations from the current or immediately preceding bucket', async () => {
    const config = parseApplicationConfig({});
    const current = new Date('2026-12-10T03:15:00Z');
    const previous = new Date('2026-12-10T03:00:00Z');
    const aggregate = vi.fn().mockReturnValue({
      exec: async () => [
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
      ],
    });
    const service = new MapService(
      new ForecastService(config),
      {
        collection: { name: 'node_submissions' },
      } as Model<NodeSubmissionEntity>,
      { aggregate } as unknown as Model<NodeEntity>,
      config,
      { collection: { name: 'agents' } } as Model<AgentEntity>,
      {
        collection: { name: 'node_observations' },
      } as Model<NodeObservationEntity>,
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
    expect(aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          $lookup: expect.objectContaining({
            from: 'node_observations',
            pipeline: expect.arrayContaining([
              { $match: { bucketStart: { $in: [current, previous] } } },
            ]),
          }),
        },
      ]),
    );
  });
});
