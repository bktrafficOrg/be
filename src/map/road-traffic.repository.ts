import { graphModelId, type TrafficModelId } from '../common/traffic-model.js';
import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import {
  AgentStatus,
  activeAgentStatuses,
} from '../control-plane/agents/entities/agent.entity.js';
import type { NodeObservationEntity } from '../control-plane/submissions/entities/node-observation.entity.js';
import type { NodeSubmissionEntity } from '../control-plane/submissions/entities/node-submission.entity.js';
import { postgresFor } from '../storage/postgres-storage.js';
import type { NodeEntity } from '../topology/entities/node.entity.js';

export type Vote = Pick<
  NodeSubmissionEntity,
  'speedRatio' | 'confidence' | 'generatedAt' | 'horizonMinutes'
>;

export type RoadForecast = Pick<
  NodeEntity,
  '_id' | 'coordinates' | 'freeFlowSpeed'
> & {
  votes: Vote[];
  observations: Pick<NodeObservationEntity, 'bucketStart' | 'observedSpeed'>[];
  names: { nodeName: string }[];
};

@Injectable()
export class RoadTrafficRepository {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  async list(
    timestamp: Date,
    nodeIds: string[] | undefined,
    previousBucket?: Date,
    modelId: TrafficModelId = graphModelId,
    bucketMs = 900_000,
  ) {
    type StoredVote = Omit<Vote, 'generatedAt'> & { generatedAt: string };
    type StoredObservation = { bucketStart: string; observedSpeed: number };
    const rows = await postgresFor(this.connection).query<{
      _id: string;
      coordinates: RoadForecast['coordinates'] | null;
      freeFlowSpeed: number | null;
      name: string | null;
      votes: StoredVote[] | null;
      observations: StoredObservation[] | null;
    }>(
      `
      SELECT n.id AS "_id", n.coordinates, n."freeFlowSpeed", name, votes, observations
      FROM nodes n
      LEFT JOIN LATERAL (
        SELECT latest.name
        FROM agent_nodes ownership
        JOIN agents a ON a.id = ownership."agentId"
        CROSS JOIN LATERAL (
          SELECT alias.name FROM agent_node_aliases alias
          WHERE alias."agentId" = a.id AND alias."nodeId" = n.id
          ORDER BY position DESC LIMIT 1
        ) latest
        WHERE ownership."nodeId" = n.id AND a.status = ANY($3::text[]) AND latest.name <> ''
        ORDER BY a."createdAt" ASC NULLS FIRST, a.id LIMIT 1
      ) naming ON TRUE
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(to_jsonb(latest) - 'id' - 'freeFlowVersion'
          ORDER BY latest."generatedAt" DESC NULLS FIRST, latest.id DESC) AS votes
        FROM (
          SELECT DISTINCT ON (s."agentId") s.id, s."speedRatio", s.confidence, s."generatedAt",
            s."horizonMinutes", s."freeFlowVersion"
          FROM node_submissions s
          WHERE $4::timestamptz IS NULL AND s."nodeId" = n.id
            AND s."timestamp" = $1::timestamptz AND s."speedRatio" >= 0
            AND COALESCE(s."modelId", 'gcn-lstm-v2') = $5
          ORDER BY s."agentId", s."generatedAt" DESC NULLS LAST, s.id DESC
        ) latest
        WHERE latest."freeFlowVersion" = COALESCE(n."freeFlowVersion", 1)
      ) predictions ON TRUE
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('observedSpeed',o."observedSpeed",'bucketStart',o."bucketStart")
          ORDER BY o."bucketStart" DESC) AS observations
        FROM node_observations o
        WHERE $4::timestamptz IS NOT NULL AND o."nodeId" = n.id
          AND o."bucketStart" IN ($1::timestamptz, $4::timestamptz)
          AND o."validUntil" - o."bucketStart" = $6::integer * interval '1 millisecond'
      ) measurements ON TRUE
      WHERE $2::uuid[] IS NULL OR n.id = ANY($2)
      `,
      [timestamp, nodeIds ?? null, [...activeAgentStatuses, AgentStatus.PAUSED], previousBucket ?? null, modelId, bucketMs],
    );
    return rows.map(({ _id, coordinates, freeFlowSpeed, name, votes, observations }): RoadForecast => ({
      _id, coordinates: coordinates ?? undefined, freeFlowSpeed: freeFlowSpeed ?? undefined,
      names: name ? [{ nodeName: name }] : [],
      votes: (votes ?? []).map(vote => ({ ...vote, generatedAt: new Date(vote.generatedAt) })),
      observations: (observations ?? []).map(observation => ({ ...observation, bucketStart: new Date(observation.bucketStart) })),
    }));
  }
}
