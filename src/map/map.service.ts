import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { graphModelId, lstmBucketMs, lstmModelId, type TrafficModelId } from '../common/traffic-model.js';
import { applicationConfig } from '../config/application.config.js';
import { OBSERVATION_BUCKET_MS } from '../control-plane/submissions/dto/observation.dto.js';
import { ForecastService } from '../forecast/forecast.service.js';
import { classifyLevel } from '../forecast/traffic-level.js';
import { RoadTrafficRepository, type Vote } from './road-traffic.repository.js';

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
    @Inject(RoadTrafficRepository) private readonly roads: RoadTrafficRepository,
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  async getTrafficForecast(targetTimeMs: number, nodeIds?: string[], modelId: TrafficModelId = graphModelId) {
    const resolvedTimestamp = modelId === lstmModelId
      ? new Date(Math.round(targetTimeMs / lstmBucketMs) * lstmBucketMs)
      : this.forecast.resolveTimeBucket(targetTimeMs).targetTimestamp;
    return this.getRoadTraffic(resolvedTimestamp, nodeIds, Date.now(), false, modelId);
  }

  async getTrafficNow(nodeIds?: string[], now = Date.now(), modelId: TrafficModelId = graphModelId) {
    const bucketMs = modelId === lstmModelId ? lstmBucketMs : OBSERVATION_BUCKET_MS;
    const boundary = Math.floor(now / bucketMs) * bucketMs;
    const currentBucket = new Date(modelId === lstmModelId ? boundary - bucketMs : boundary);
    return this.getRoadTraffic(currentBucket, nodeIds, now, true, modelId);
  }

  private async getRoadTraffic(
    resolvedTimestamp: Date,
    nodeIds: string[] | undefined,
    now: number,
    observed: boolean,
    modelId: TrafficModelId,
  ) {
    const {
      staleMinutes,
      disputeSpread,
      levels: thresholds,
    } = this.config.forecast;

    const bucketMs = modelId === lstmModelId ? lstmBucketMs : OBSERVATION_BUCKET_MS;
    const roads = await this.roads.list(
      resolvedTimestamp, nodeIds, observed
        ? new Date(resolvedTimestamp.getTime() - bucketMs)
        : undefined,
      modelId,
      bucketMs,
    );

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
                : new Date(bucketStart.getTime() + bucketMs),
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
      ...(!observed && modelId === lstmModelId && {
        modelId,
        targetStart: new Date(resolvedTimestamp.getTime() - bucketMs),
        targetEnd: resolvedTimestamp,
      }),
      thresholds,
      data,
      ...(observed && { type: 'real' as const }),
    };
  }
}
