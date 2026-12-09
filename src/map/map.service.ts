import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { applicationConfig } from '../config/application.config.js';
import {
  AgentEntity,
  AgentStatus,
  activeAgentStatuses,
} from '../control-plane/agents/entities/agent.entity.js';
import { OBSERVATION_BUCKET_MS } from '../control-plane/submissions/dto/observation.dto.js';
import { NodeObservationEntity } from '../control-plane/submissions/entities/node-observation.entity.js';
import { NodeSubmissionEntity } from '../control-plane/submissions/entities/node-submission.entity.js';
import { ForecastService } from '../forecast/forecast.service.js';
import { classifyLevel } from '../forecast/traffic-level.js';
import { NodeEntity } from '../topology/entities/node.entity.js';

type Vote = Pick<
  NodeSubmissionEntity,
  'speedRatio' | 'confidence' | 'generatedAt' | 'horizonMinutes'
>;
type RoadForecast = Pick<
  NodeEntity,
  '_id' | 'coordinates' | 'freeFlowSpeed'
> & {
  votes: Vote[];
  observations: Pick<NodeObservationEntity, 'bucketStart' | 'observedSpeed'>[];
  names: { nodeName: string }[];
};

function recencyWeight(now: number, generatedAt: Date) {
  const ageMinutes = Math.max(0, now - generatedAt.getTime()) / 60_000;
  return 1 / (1 + ageMinutes / 15);
}

function combineSpeedRatio(votes: Vote[], now: number) {
  if (votes.length === 1) return votes[0].speedRatio;
  if (votes.length === 2) {
    const weights = votes.map(({ generatedAt }) =>
      recencyWeight(now, generatedAt),
    );
    return (
      (votes[0].speedRatio * weights[0] + votes[1].speedRatio * weights[1]) /
      (weights[0] + weights[1])
    );
  }
  const ratios = votes
    .map(({ speedRatio }) => speedRatio)
    .sort((a, b) => a - b);
  const middle = Math.floor(ratios.length / 2);
  return ratios.length % 2
    ? ratios[middle]
    : (ratios[middle - 1] + ratios[middle]) / 2;
}

@Injectable()
export class MapService {
  constructor(
    @Inject(ForecastService) private readonly forecast: ForecastService,
    @InjectModel(NodeSubmissionEntity.name)
    private readonly submissions: Model<NodeSubmissionEntity>,
    @InjectModel(NodeEntity.name)
    private readonly nodes: Model<NodeEntity>,
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @InjectModel(AgentEntity.name)
    private readonly agents: Model<AgentEntity>,
    @InjectModel(NodeObservationEntity.name)
    private readonly observations: Model<NodeObservationEntity>,
  ) {}

  async getTrafficForecast(targetTimeMs: number, nodeIds?: string[]) {
    const { targetTimestamp: resolvedTimestamp } =
      this.forecast.resolveTimeBucket(targetTimeMs);
    return this.getRoadTraffic(resolvedTimestamp, nodeIds, Date.now(), false);
  }

  async getTrafficNow(nodeIds?: string[], now = Date.now()) {
    const currentBucket = new Date(
      Math.floor(now / OBSERVATION_BUCKET_MS) * OBSERVATION_BUCKET_MS,
    );
    return this.getRoadTraffic(currentBucket, nodeIds, now, true);
  }

  private async getRoadTraffic(
    resolvedTimestamp: Date,
    nodeIds: string[] | undefined,
    now: number,
    observed: boolean,
  ) {
    const {
      staleMinutes,
      disputeSpread,
      levels: thresholds,
    } = this.config.forecast;

    const roads = await this.nodes
      .aggregate<RoadForecast>([
        ...(nodeIds ? [{ $match: { _id: { $in: nodeIds } } }] : []),
        observed
          ? {
              $lookup: {
                from: this.observations.collection.name,
                localField: '_id',
                foreignField: 'nodeId',
                pipeline: [
                  {
                    $match: {
                      bucketStart: {
                        $in: [
                          resolvedTimestamp,
                          new Date(
                            resolvedTimestamp.getTime() - OBSERVATION_BUCKET_MS,
                          ),
                        ],
                      },
                    },
                  },
                  { $sort: { bucketStart: -1 } },
                  { $project: { _id: 0, bucketStart: 1, observedSpeed: 1 } },
                ],
                as: 'observations',
              },
            }
          : {
              $lookup: {
                from: this.submissions.collection.name,
                localField: '_id',
                foreignField: 'nodeId',
                let: { currentVersion: { $ifNull: ['$freeFlowVersion', 1] } },
                pipeline: [
                  {
                    $match: {
                      timestamp: resolvedTimestamp,
                      speedRatio: { $gte: 0 },
                    },
                  },
                  { $sort: { generatedAt: -1, _id: -1 } },
                  { $group: { _id: '$agentId', vote: { $first: '$$ROOT' } } },
                  {
                    $match: {
                      $expr: {
                        $eq: ['$vote.freeFlowVersion', '$$currentVersion'],
                      },
                    },
                  },
                  { $sort: { 'vote.generatedAt': -1, 'vote._id': -1 } },
                  { $replaceWith: '$vote' },
                  {
                    $project: {
                      _id: 0,
                      speedRatio: 1,
                      confidence: 1,
                      generatedAt: 1,
                      horizonMinutes: 1,
                    },
                  },
                ],
                as: 'votes',
              },
            },
        {
          $lookup: {
            from: this.agents.collection.name,
            localField: '_id',
            foreignField: 'managedNodes',
            let: { nodeId: '$_id' },
            pipeline: [
              {
                $match: {
                  status: { $in: [...activeAgentStatuses, AgentStatus.PAUSED] },
                },
              },
              {
                $set: {
                  alias: {
                    $last: {
                      $filter: {
                        input: { $ifNull: ['$nodeAliases', []] },
                        cond: { $eq: ['$$this.nodeId', '$$nodeId'] },
                      },
                    },
                  },
                },
              },
              { $match: { 'alias.name': { $type: 'string', $ne: '' } } },
              { $sort: { createdAt: 1, _id: 1 } },
              { $limit: 1 },
              { $project: { _id: 0, nodeName: '$alias.name' } },
            ],
            as: 'names',
          },
        },
        {
          $project: {
            coordinates: 1,
            freeFlowSpeed: 1,
            votes: 1,
            observations: 1,
            names: 1,
          },
        },
      ])
      .exec();

    const data = roads.map(
      ({
        _id: nodeId,
        coordinates,
        freeFlowSpeed,
        votes,
        names,
        observations,
      }) => {
        const nodeName = names[0]?.nodeName;
        if (observed) {
          const bucketStart = observations[0]?.bucketStart ?? null;
          const current = observations.filter(
            (row) => row.bucketStart.getTime() === bucketStart?.getTime(),
          );
          const agentCount = current.length;
          const speedKmh = agentCount
            ? current.reduce(
                (mean, { observedSpeed }, index) =>
                  mean + (observedSpeed - mean) / (index + 1),
                0,
              )
            : null;
          const speedRatio =
            speedKmh !== null && freeFlowSpeed
              ? speedKmh / freeFlowSpeed
              : null;
          return {
            nodeId,
            ...(nodeName && { nodeName }),
            polyline: coordinates ?? null,
            speedKmh,
            speedRatio,
            level: classifyLevel(speedRatio, thresholds),
            confidence: null,
            agentCount,
            spread: null,
            disputed: false,
            stale: bucketStart !== null && bucketStart < resolvedTimestamp,
            horizonMinutes: null,
            generatedAt: null,
            bucketStart,
            validUntil:
              bucketStart === null
                ? null
                : new Date(bucketStart.getTime() + OBSERVATION_BUCKET_MS),
          };
        }
        const fresh = votes.filter(
          ({ generatedAt }) =>
            now - generatedAt.getTime() <= staleMinutes * 60_000,
        );
        const stale = fresh.length === 0 && votes.length > 0;
        const selected = stale ? votes.slice(0, 1) : fresh;
        const agentCount = selected.length;
        const speedRatio = agentCount ? combineSpeedRatio(selected, now) : null;
        const ratios = selected.map((vote) => vote.speedRatio);
        const spread = agentCount
          ? Math.max(...ratios) - Math.min(...ratios)
          : null;
        return {
          nodeId,
          ...(nodeName && { nodeName }),
          polyline: coordinates ?? null,
          speedRatio,
          speedKmh:
            speedRatio !== null && freeFlowSpeed
              ? speedRatio * freeFlowSpeed
              : null,
          level: classifyLevel(speedRatio, thresholds),
          confidence: agentCount
            ? selected.reduce((sum, vote) => sum + vote.confidence, 0) /
              agentCount
            : null,
          agentCount,
          spread,
          disputed: spread !== null && spread > disputeSpread,
          horizonMinutes: selected[0]?.horizonMinutes ?? null,
          stale,
          generatedAt: selected[0]?.generatedAt ?? null,
        };
      },
    );

    return {
      resolvedTimestamp,
      thresholds,
      data,
      ...(observed && { type: 'real' as const }),
    };
  }
}
