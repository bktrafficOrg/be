import { Inject, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { NodeSubmissionEntity } from '../control-plane/submissions/entities/node-submission.entity.js';
import { ForecastService } from '../forecast/forecast.service.js';
import { NodeEntity } from '../topology/entities/node.entity.js';

export interface TrafficForecastRow {
  nodeId: string;
  averageSpeed: number;
  polyline: [number, number][] | null;
}

@Injectable()
export class MapService {
  constructor(
    @Inject(ForecastService) private readonly forecast: ForecastService,
    @InjectModel(NodeSubmissionEntity.name)
    private readonly submissions: Model<NodeSubmissionEntity>,
    @InjectModel(NodeEntity.name) private readonly nodes: Model<NodeEntity>,
  ) {}

  async getTrafficForecast(targetTimeMs: number) {
    const { targetTimestamp: resolvedTimestamp } =
      this.forecast.resolveTimeBucket(targetTimeMs);
    const data = await this.submissions
      .aggregate<TrafficForecastRow>([
        { $match: { timestamp: resolvedTimestamp } },
        {
          $group: { _id: '$nodeId', averageSpeed: { $avg: '$predictedSpeed' } },
        },
        {
          $lookup: {
            from: this.nodes.collection.name,
            localField: '_id',
            foreignField: '_id',
            as: 'node',
          },
        },
        { $unwind: '$node' },
        {
          $project: {
            _id: 0,
            nodeId: '$_id',
            averageSpeed: 1,
            polyline: { $ifNull: ['$node.coordinates', null] },
          },
        },
      ])
      .exec();
    return { resolvedTimestamp, data };
  }
}
