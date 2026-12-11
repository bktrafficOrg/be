import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import {
  AgentStatus,
  activeAgentStatuses,
} from '../control-plane/agents/entities/agent.entity.js';
import type { NodeObservationEntity } from '../control-plane/submissions/entities/node-observation.entity.js';
import type { NodeSubmissionEntity } from '../control-plane/submissions/entities/node-submission.entity.js';
import { decode, json } from '../storage/postgres-document.js';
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
  ) {
    const rows = await postgresFor(this.connection).query<{
      document: unknown;
    }>(
      `
      SELECT n.document || jsonb_build_object(
        'names', CASE WHEN name IS NULL THEN '[]'::jsonb
          ELSE jsonb_build_array(jsonb_build_object('nodeName', name)) END,
        'votes', COALESCE(votes, '[]'::jsonb),
        'observations', COALESCE(observations, '[]'::jsonb)
      ) AS document
      FROM nodes n
      LEFT JOIN LATERAL (
        SELECT latest.alias->>'name' AS name
        FROM agents a
        CROSS JOIN LATERAL (
          SELECT alias FROM jsonb_array_elements(COALESCE(a.document->'nodeAliases', '[]'::jsonb))
            WITH ORDINALITY AS aliases(alias, position)
          WHERE alias->>'nodeId' = n.id ORDER BY position DESC LIMIT 1
        ) latest
        WHERE a.document->'managedNodes' ? n.id
          AND a.document->'status' = ANY($3::jsonb[])
          AND jsonb_typeof(latest.alias->'name') = 'string'
          AND latest.alias->>'name' <> ''
        ORDER BY a.document->'createdAt' ASC NULLS FIRST, a.id LIMIT 1
      ) naming ON TRUE
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(vote ORDER BY vote->'generatedAt' DESC, id DESC) AS votes
        FROM (
          SELECT DISTINCT ON (s.document->'agentId') s.id, s.document AS vote
          FROM node_submissions s
          WHERE $4::jsonb IS NULL AND s.document->'nodeId' = n.document->'_id'
            AND s.document->'timestamp' = $1::jsonb
            AND jsonb_typeof(s.document->'speedRatio') = 'number'
            AND s.document->'speedRatio' >= '0'::jsonb
          ORDER BY s.document->'agentId', s.document->'generatedAt' DESC, s.id DESC
        ) latest
        WHERE vote->'freeFlowVersion' = COALESCE(n.document->'freeFlowVersion', '1'::jsonb)
      ) predictions ON TRUE
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(o.document ORDER BY o.document->'bucketStart' DESC) AS observations
        FROM node_observations o
        WHERE $4::jsonb IS NOT NULL AND o.document->'nodeId' = n.document->'_id'
          AND o.document->'bucketStart' IN ($1::jsonb, $4::jsonb)
      ) measurements ON TRUE
      WHERE $2::text[] IS NULL OR n.id = ANY($2)
    `,
      [
        json(timestamp),
        nodeIds ?? null,
        [...activeAgentStatuses, AgentStatus.PAUSED].map(json),
        previousBucket ? json(previousBucket) : null,
      ],
    );
    return rows.map(({ document }) => decode<RoadForecast>(document));
  }
}
