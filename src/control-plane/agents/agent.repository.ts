import { json } from '../../storage/postgres-document.js';
import { postgresFor } from '../../storage/postgres-storage.js';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model } from 'mongoose';
import {
  AgentEntity,
  type AgentNodeAlias,
  AgentStatus,
  activeAgentStatuses,
  quotaAgentStatuses,
} from './entities/agent.entity.js';

import type { LocalTrainingMetrics, TrainingMetrics } from './training-metrics.js';

@Injectable()
export class AgentRepository {
  constructor(
    @InjectModel(AgentEntity.name) private readonly agents: Model<AgentEntity>,
  ) {}

  async statistics(session: ClientSession, ownerId?: string) {
    const [result] = await postgresFor(this.agents.db).query<{
      totalAgents: number;
      enabledAgents: number;
      quotaUsed: number;
      managedNodes: number;
    }>(`
      WITH owned AS (
        SELECT document->'status' AS status, document->'managedNodes' AS nodes,
          document->>'flMode' AS mode
        FROM agents WHERE $1::jsonb IS NULL OR document->'ownerId' = $1
      )
      SELECT
        count(*)::int AS "totalAgents",
        (count(*) FILTER (WHERE status = ANY($2::jsonb[])
          AND jsonb_array_length(COALESCE(nodes, '[]'::jsonb)) > 0))::int AS "enabledAgents",
        (count(*) FILTER (WHERE status IS DISTINCT FROM '"REVOKED"'::jsonb
          AND mode IS DISTINCT FROM 'PRIVATE'))::int AS "quotaUsed",
        (SELECT count(DISTINCT node)::int FROM owned, jsonb_array_elements(nodes) AS node) AS "managedNodes"
      FROM owned
    `, [ownerId ? json(ownerId) : null, activeAgentStatuses.map(json)], session);
    return result;
  }

  healthRecords(ownerId?: string, session?: ClientSession) {
    return this.agents
      .find(ownerId === undefined ? {} : { ownerId })
      .select({
        status: 1,
        managedNodes: 1,
        monitoringSince: 1,
        nodeMonitoringSince: 1,
        lastSubmissions: 1,
        createdAt: 1,
      })
      .read('primary')
      .session(session ?? null)
      .lean()
      .cursor();
  }

  findSummary(agentId: string, ownerId?: string) {
    return this.agents
      .findOne({ _id: agentId, ...(ownerId && { ownerId }) })
      .select({
        _id: 1,
        ownerId: 1,
        name: 1,
        description: 1,
        flMode: 1,
        privateByPlanQuota: 1,
        localTrainingEpochs: 1,
        localTrainingCron: 1,
        autoLocalTrainEnabled: 1,
        localTraining: 1,
        status: 1,
        managedNodes: 1,
        monitoringSince: 1,
        controlPlaneConnectedAt: 1,
        lastSeenAt: 1,
        schemaVersion: 1,
        latestTrainingMetrics: 1,
        localTrainingHistory: 1,
        lastSubmissions: 1,
        nodeMonitoringSince: 1,
        createdAt: 1,
      })
      .read('primary')
      .lean()
      .exec();
  }

  list(ownerId?: string, after?: string) {
    return this.agents
      .find(
        {
          ...(ownerId && { ownerId }),
          ...(after && { _id: { $gt: after } }),
        },
        {
          _id: 1,
          ownerId: 1,
          name: 1,
          description: 1,
          status: 1,
          flMode: 1,
          privateByPlanQuota: 1,
          localTrainingEpochs: 1,
          localTrainingCron: 1,
          autoLocalTrainEnabled: 1,
          localTraining: 1,
          managedNodes: 1,
          createdAt: 1,
          monitoringSince: 1,
          controlPlaneConnectedAt: 1,
          lastSeenAt: 1,
          schemaVersion: 1,
          lastSubmissions: 1,
          nodeMonitoringSince: 1,
        },
      )
      .read('primary')
      .sort({ _id: 1 })
      .limit(51)
      .lean()
      .exec();
  }

  async setStatus(
    agentId: string,
    status: AgentStatus,
    session: ClientSession,
  ) {
    await this.agents.updateOne(
      { _id: agentId },
      {
        $set: {
          status,
          ...(status === AgentStatus.OFFLINE && {
            monitoringSince: new Date(),
          }),
        },
      },
      { session },
    );
  }

  exists(agentId: string, session: ClientSession) {
    return this.agents.exists({ _id: agentId }).session(session).exec();
  }

  findCredentials(agentId: string) {
    return this.agents
      .findOne({
        _id: agentId,
        status: { $in: activeAgentStatuses },
        'managedNodes.0': { $exists: true },
      })
      .select({
        _id: 1,
        ownerId: 1,
        apiKeyHash: 1,
        managedNodes: 1,
        flTrainingAllowed: 1,
        flMode: 1,
      })
      .lean()
      .exec();
  }

  async reportSchemaVersion(
    agentId: string,
    apiKeyHash: string,
    schemaVersion: string,
  ) {
    await this.agents.updateOne(
      {
        _id: agentId,
        apiKeyHash,
        status: { $in: activeAgentStatuses },
        schemaVersion: { $ne: schemaVersion },
      },
      { $set: { schemaVersion } },
      { timestamps: false },
    );
  }

  recordConnection(agentId: string, apiKeyHash: string, session: ClientSession) {
    return this.agents.findOneAndUpdate(
      { _id: agentId, apiKeyHash, status: { $in: activeAgentStatuses } },
      { $max: { lastSeenAt: new Date() } },
      { session, timestamps: false },
    ).select('flMode').lean().exec();
  }

  lockFlAccess(agentIds: string[], session: ClientSession) {
    return postgresFor(this.agents.db).query<{ id: string; mode: string | null }>(
      `SELECT id, document->>'flMode' AS mode FROM agents
       WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
      [agentIds],
      session,
    );
  }

  async saveTrainingMetrics(
    agentId: string,
    apiKeyHash: string,
    report: TrainingMetrics,
  ) {
    await this.agents.updateOne(
      {
        _id: agentId,
        apiKeyHash,
        status: { $in: activeAgentStatuses },
        flMode: { $ne: 'PRIVATE' },
        $or: [
          { latestTrainingMetrics: { $exists: false } },
          { 'latestTrainingMetrics.timestamp': { $lt: report.timestamp } },
        ],
      },
      {
        $set: { latestTrainingMetrics: report },
        $max: { lastSeenAt: new Date() },
      },
      { timestamps: false },
    );
  }

  async saveLocalTrainingMetrics(
    agentId: string,
    apiKeyHash: string,
    report: LocalTrainingMetrics,
  ) {
    await this.agents.updateOne(
      {
        _id: agentId,
        apiKeyHash,
        status: { $in: activeAgentStatuses },
        'localTrainingHistory.trainedAt': { $ne: report.trainedAt },
      },
      {
        $push: {
          localTrainingHistory: {
            $each: [report],
            $sort: { trainedAt: -1 },
            $slice: 50,
          },
        },
        $max: { lastSeenAt: new Date() },
      },
      { timestamps: false },
    );
  }

  async replaceKey(
    agentId: string,
    ownerId: string | undefined,
    apiKeyHash: string,
    session: ClientSession,
  ) {
    const result = await this.agents.updateOne(
      {
        _id: agentId,
        ...(ownerId && { ownerId }),
        status: { $in: quotaAgentStatuses },
        'managedNodes.0': { $exists: true },
      },
      { $set: { apiKeyHash } },
      { session },
    );
    return result.matchedCount === 1;
  }

  async upgradeApiKeyHash(
    agentId: string,
    currentHash: string,
    apiKeyHash: string,
  ) {
    await this.agents.updateOne(
      {
        _id: agentId,
        apiKeyHash: currentHash,
        status: { $in: activeAgentStatuses },
      },
      { $set: { apiKeyHash } },
    );
  }

  async setFlTrainingAccess(
    agentId: string,
    enabled: boolean,
    session: ClientSession,
  ) {
    const result = await this.agents.updateOne(
      { _id: agentId },
      { $set: { flTrainingAllowed: enabled } },
      { session },
    );
    return result.matchedCount === 1;
  }

  async countPublic(ownerId: string, session: ClientSession) {
    const [row] = await postgresFor(this.agents.db).query<{ count: number }>(`
      SELECT count(*)::int AS count FROM agents
      WHERE document->'ownerId' = $1::jsonb
        AND document->>'status' IS DISTINCT FROM 'REVOKED'
        AND document->>'flMode' IS DISTINCT FROM 'PRIVATE'
    `, [json(ownerId)], session);
    return row.count;
  }

  async createAgent(
    agent: Required<
      Pick<AgentEntity, '_id' | 'ownerId' | 'apiKeyHash' | 'managedNodes'>
    > &
      Pick<
        AgentEntity,
        | 'name'
        | 'description'
        | 'connections'
        | 'nodeAliases'
        | 'flMode'
        | 'localTrainingEpochs'
        | 'localTrainingCron'
      >,
    session: ClientSession,
  ) {
    await new this.agents({
      ...agent,
      status: AgentStatus.ONLINE,
      monitoringSince: new Date(),
    }).save({ session });
  }

  hasName(ownerId: string, name: string, session: ClientSession) {
    return this.agents
      .exists({ ownerId, name })
      .collation({ locale: 'en', strength: 2 })
      .session(session)
      .exec();
  }

  async updateConfig(
    agentId: string,
    patch: Pick<
      AgentEntity,
      | 'flMode'
      | 'localTrainingEpochs'
      | 'localTrainingCron'
      | 'autoLocalTrainEnabled'
      | 'localTraining'
    >,
    session: ClientSession,
  ) {
    const { localTraining, ...settings } = patch;
    await this.agents.updateOne(
      { _id: agentId },
      {
        ...(settings.flMode === 'PUBLIC' && {
          $unset: { privateByPlanQuota: 1 },
        }),
        $set: {
          ...settings,
          ...(localTraining?.enforceMinBuckets !== undefined && {
            'localTraining.enforceMinBuckets': localTraining.enforceMinBuckets,
          }),
          ...(localTraining?.minTrainingBuckets !== undefined && {
            'localTraining.minTrainingBuckets': localTraining.minTrainingBuckets,
          }),
        },
      },
      { session, runValidators: true },
    );
  }

  async createDraft(
    agent: Pick<
      AgentEntity,
      | '_id'
      | 'ownerId'
      | 'name'
      | 'description'
      | 'flMode'
      | 'localTrainingEpochs'
      | 'localTrainingCron'
    >,
    session: ClientSession,
  ) {
    await new this.agents({
      ...agent,
      status: AgentStatus.DRAFT,
      managedNodes: [],
    }).save({ session });
  }

  async addDraftNode(
    agentId: string,
    alias: AgentNodeAlias,
    pending: { cells?: Set<string>; freeFlowSpeed?: number },
    session: ClientSession,
  ) {
    await this.agents.updateOne(
      { _id: agentId, status: AgentStatus.DRAFT },
      {
        $push: { managedNodes: alias.nodeId, nodeAliases: alias },
        $set: {
          ...(pending.cells?.size && {
            [`draftCoverage.${alias.nodeId}`]: [...pending.cells],
          }),
          ...(pending.freeFlowSpeed !== undefined && {
            [`draftFreeFlowSpeeds.${alias.nodeId}`]: pending.freeFlowSpeed,
          }),
        },
      },
      { session },
    );
  }

  async setNodeAliases(
    agentId: string,
    nodeAliases: AgentNodeAlias[],
    session: ClientSession,
  ) {
    await this.agents.updateOne(
      { _id: agentId },
      { $set: { nodeAliases } },
      { session },
    );
  }

  async setSetupConnections(
    agentId: string,
    connections: NonNullable<AgentEntity['connections']>,
    session: ClientSession,
  ) {
    await this.agents.updateOne(
      { _id: agentId },
      { $set: { connections } },
      { session },
    );
  }

  async activateDraft(
    agentId: string,
    apiKeyHash: string,
    session: ClientSession,
  ) {
    await this.agents.updateOne(
      { _id: agentId, status: AgentStatus.DRAFT },
      {
        $set: {
          status: AgentStatus.OFFLINE,
          apiKeyHash,
          monitoringSince: new Date(),
        },
        $unset: { draftCoverage: 1, draftFreeFlowSpeeds: 1 },
      },
      { session },
    );
  }

  async enrollLegacyAgent(
    agentId: string,
    ownerId: string,
    apiKeyHash: string,
    session: ClientSession,
  ) {
    const result = await this.agents.updateOne(
      {
        _id: agentId,
        ownerId: { $exists: false },
        apiKeyHash: { $exists: false },
        'managedNodes.0': { $exists: true },
        $or: [{ status: AgentStatus.REVOKED }, { status: { $exists: false } }],
      },
      {
        $set: {
          ownerId,
          apiKeyHash,
          status: AgentStatus.OFFLINE,
          monitoringSince: new Date(),
        },
      },
      { session },
    );
    return result.matchedCount === 1;
  }

  async revokeOwnedAgents(ownerId: string, session: ClientSession) {
    const result = await this.agents.updateMany(
      { ownerId, status: { $in: quotaAgentStatuses } },
      { $set: { status: AgentStatus.REVOKED } },
      { session },
    );
    return result.modifiedCount;
  }

  async lockSubmissionAccess(
    agentId: string,
    nodeIds: string[],
    session: ClientSession,
    apiKeyHash?: string,
    receivedAt = new Date(),
    publicOnly = false,
  ) {
    // Write the same agent document as suspension and deletion to serialize access changes.
    const result = await this.agents.updateOne(
      {
        _id: agentId,
        status: { $in: activeAgentStatuses },
        managedNodes: { $all: nodeIds },
        ...(publicOnly && {
          $or: [{ flMode: 'PUBLIC' }, { flMode: { $exists: false } }],
        }),
        ...(apiKeyHash && { apiKeyHash }),
      },
      {
        $inc: { submissionVersion: 1 },
        $max: {
          lastSeenAt: receivedAt,
          ...(!publicOnly &&
            Object.fromEntries(
              nodeIds.map((nodeId) => [
                `lastSubmissions.${nodeId}`,
                receivedAt,
              ]),
            )),
        },
      },
      { session, timestamps: false },
    );
    return result.matchedCount === 1;
  }
}
