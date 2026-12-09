import { DEFAULT_SCHEMA_VERSION } from '../../common/schema-version.js';
import {
  Injectable,
  UnauthorizedException,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';
import {
  AgentEntity,
  AgentStatus,
  activeAgentStatuses,
  DEFAULT_LOCAL_TRAINING_EPOCHS,
  DEFAULT_LOCAL_TRAINING_CRON,
  DEFAULT_LOCAL_TRAINING_BUCKETS,
} from '../../control-plane/agents/entities/agent.entity.js';
import { NodeEntity } from '../entities/node.entity.js';
import { buildAgentTopology } from '../../control-plane/agents/agent-topology.js';

export interface TopologyRegistrationPlan {
  nodeIds: string[];
  pathNodeIds: string[];
  newNodes: NodeEntity[];
  extendedNodes: Map<string, Set<string>>;
}

const GRAPH_LOCK_ID = 'topology';

function monitoringFields(nodeIds: string[], now: Date) {
  return Object.fromEntries(
    nodeIds.map((id) => [`nodeMonitoringSince.${id}`, now]),
  );
}

@Injectable()
export class MongoRegistrationRepository implements OnModuleInit {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(AgentEntity.name) private readonly agents: Model<AgentEntity>,
    @InjectModel(NodeEntity.name) private readonly nodes: Model<NodeEntity>,
  ) {}

  private get graphLocks() {
    return this.connection.collection<{ _id: string; version: number }>(
      'topology_locks',
    );
  }

  async onModuleInit() {
    await Promise.all([this.agents.init(), this.nodes.init()]);
    await this.graphLocks.updateOne(
      { _id: GRAPH_LOCK_ID },
      { $setOnInsert: { version: 0 } },
      { upsert: true, writeConcern: { w: 'majority' } },
    );
  }

  async mutateGraph<T>(operation: (session: ClientSession) => Promise<T>) {
    return this.transact(async (session) => {
      // Take the same write lock before reading candidates or references, even
      // when there are no matching nodes yet. MongoDB retries write conflicts.
      const lock = await this.graphLocks.updateOne(
        { _id: GRAPH_LOCK_ID },
        { $inc: { version: 1 } },
        { session },
      );
      if (lock.matchedCount !== 1) {
        throw new Error('Topology transaction lock is missing.');
      }
      return operation(session);
    });
  }

  async transact<T>(operation: (session: ClientSession) => Promise<T>) {
    return this.connection.transaction(operation, {
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
  }

  async findCandidates(cells: string[], session: ClientSession) {
    return this.nodes
      .find({ h3Cells: { $in: cells } }, { _id: 1, h3Cells: 1 })
      .session(session)
      .lean<Pick<NodeEntity, '_id' | 'h3Cells'>[]>()
      .exec();
  }

  findActiveAgent(
    agentId: string,
    session?: ClientSession,
    apiKeyHash?: string,
  ) {
    return this.agents
      .findOne({
        _id: agentId,
        status: { $in: activeAgentStatuses },
        'managedNodes.0': { $exists: true },
        ...(apiKeyHash && { apiKeyHash }),
      })
      .session(session ?? null)
      .lean()
      .exec();
  }

  async saveRegistration(
    agentId: string,
    plan: TopologyRegistrationPlan,
    session: ClientSession,
    options?: { activationHash?: string; previousNodes: string[] },
  ) {
    const { nodeIds } = plan;
    const now = new Date();
    const previous = new Set(options?.previousNodes);
    const activationHash = options?.activationHash;
    const monitoring =
      options && !activationHash
        ? monitoringFields(
            nodeIds.filter((id) => !previous.has(id)),
            now,
          )
        : {};
    const agent = await this.agents
      .findOneAndUpdate(
        { _id: agentId, status: { $in: activeAgentStatuses } },
        {
          $addToSet: { managedNodes: { $each: nodeIds } },
          $set: {
            status: AgentStatus.ONLINE,
            ...monitoring,
            ...(activationHash && {
              apiKeyHash: activationHash,
              monitoringSince: now,
            }),
          },
        },
        { session, returnDocument: 'after' },
      )
      .lean()
      .exec();
    if (!agent) throw new UnauthorizedException('Agent is unavailable.');
    await this.saveNodeCoverage(plan, session);
    return agent.managedNodes;
  }

  async saveNodeCoverage(
    { newNodes, extendedNodes }: TopologyRegistrationPlan,
    session: ClientSession,
  ) {
    if (newNodes.length) await this.nodes.insertMany(newNodes, { session });
    if (extendedNodes.size) {
      // Matching under the graph lock already removed cells present in each node.
      await this.nodes.bulkWrite(
        Array.from(extendedNodes, ([_id, cells]) => ({
          updateOne: {
            filter: { _id },
            update: { $push: { h3Cells: { $each: [...cells] } } },
          },
        })),
        { session },
      );
    }
  }

  async importLegacyRegistration(
    agent: Pick<AgentEntity, '_id' | 'managedNodes'>,
    newNodes: NodeEntity[],
    session: ClientSession,
  ) {
    await this.nodes.insertMany(newNodes, { session });
    await new this.agents({ ...agent, status: AgentStatus.REVOKED }).save({
      session,
    });
  }

  async findAgent(
    agentId: string,
    ownerId?: string,
    includeCoverage = true,
    apiKeyHash?: string,
  ) {
    return this.connection.transaction(
      async (session) => {
        const agent = await this.agents
          .findOne({
            _id: agentId,
            ...(ownerId && { ownerId }),
            ...(apiKeyHash && {
              apiKeyHash,
              status: { $in: activeAgentStatuses },
            }),
          })
          .select(includeCoverage ? '' : '+draftFreeFlowSpeeds')
          .session(session)
          .lean()
          .populate<{ managedNodes: NodeEntity[] }>({
            path: 'managedNodes',
            select: `_id coordinates freeFlowSpeed freeFlowVersion freeFlowNeedsReview speedLimit roadClass lengthM${includeCoverage ? ' h3Cells' : ''}`,
            options: { session },
          })
          .exec();

        if (!agent) return null;

        if (apiKeyHash) {
          const seenAt = new Date();
          await this.agents.updateOne(
            { _id: agentId },
            {
              $max: { lastSeenAt: seenAt },
              ...(!agent.controlPlaneConnectedAt && {
                $set: { controlPlaneConnectedAt: seenAt },
              }),
            },
            { session, timestamps: false },
          );
        }

        const managedNodes = agent.managedNodes.map((node) => node._id);
        return {
          agentId: agent._id,
          flMode: agent.flMode ?? 'PUBLIC',
          localTrainingEpochs:
            agent.localTrainingEpochs ?? DEFAULT_LOCAL_TRAINING_EPOCHS,
          localTrainingCron:
            agent.localTrainingCron ?? DEFAULT_LOCAL_TRAINING_CRON,
          autoLocalTrainEnabled: agent.autoLocalTrainEnabled ?? true,
          localTraining: { ...DEFAULT_LOCAL_TRAINING_BUCKETS, ...agent.localTraining },
          schemaVersion: agent.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
          managedNodes,
          nodes: agent.managedNodes,
          topology: buildAgentTopology(
            managedNodes,
            agent.nodeAliases,
            agent.connections,
            agent.topology,
          ),
          ...(agent.connections?.length && { connections: agent.connections }),
          ...(agent.nodeAliases?.length && { nodeAliases: agent.nodeAliases }),
          ...(agent.draftFreeFlowSpeeds && {
            draftFreeFlowSpeeds: agent.draftFreeFlowSpeeds,
          }),
        };
      },
      { readPreference: 'primary', readConcern: { level: 'snapshot' } },
    );
  }

  findAgentForAssignment(
    agentId: string,
    ownerId: string | undefined,
    session: ClientSession,
  ) {
    return this.agents
      .findOne({
        _id: agentId,
        ...(ownerId && { ownerId }),
      })
      .select({
        managedNodes: 1,
        status: 1,
        flMode: 1,
        localTrainingEpochs: 1,
        localTrainingCron: 1,
        autoLocalTrainEnabled: 1,
        localTraining: 1,
        nodeAliases: 1,
        connections: 1,
        topology: 1,
        lastSubmissions: 1,
        draftCoverage: 1,
        draftFreeFlowSpeeds: 1,
      })
      .session(session)
      .lean()
      .exec();
  }

  countNodes(nodeIds: string[], session: ClientSession) {
    return this.nodes
      .countDocuments({ _id: { $in: nodeIds } })
      .session(session)
      .exec();
  }

  forecastNodes(nodeIds: string[], session: ClientSession) {
    return this.nodes
      .find({ _id: { $in: nodeIds } }, '_id freeFlowSpeed freeFlowVersion')
      .session(session)
      .lean()
      .exec();
  }

  async updateRoadMetadata(
    nodeId: string,
    metadata: Partial<
      Pick<NodeEntity, 'freeFlowSpeed' | 'speedLimit' | 'roadClass' | 'lengthM'>
    >,
    session: ClientSession,
    segment?: {
      agentId: string;
      coordinates: NonNullable<NodeEntity['coordinates']>;
      h3Cells: string[];
    },
  ) {
    if (!segment && !Object.keys(metadata).length)
      return this.nodes.findById(nodeId).session(session).lean().exec();
    const shared =
      segment &&
      (await this.agents
        .exists({ _id: { $ne: segment.agentId }, managedNodes: nodeId })
        .session(session));
    const node = await this.nodes
      .findOneAndUpdate(
        { _id: nodeId },
        [
          {
            $set: {
              ...Object.fromEntries(
                Object.entries(metadata).map(([field, value]) => [
                  field,
                  { $literal: value },
                ]),
              ),
              ...(segment && {
                coordinates: { $literal: segment.coordinates },
                h3Cells: shared
                  ? {
                      $concatArrays: [
                        { $literal: segment.h3Cells },
                        {
                          $filter: {
                            input: '$h3Cells',
                            cond: {
                              $not: [{ $in: ['$$this', segment.h3Cells] }],
                            },
                          },
                        },
                      ],
                    }
                  : { $literal: segment.h3Cells },
              }),
              ...(metadata.freeFlowSpeed !== undefined && {
                freeFlowNeedsReview: false,
                freeFlowVersion: {
                  $add: [
                    { $ifNull: ['$freeFlowVersion', 1] },
                    {
                      $cond: [
                        { $eq: ['$freeFlowSpeed', metadata.freeFlowSpeed] },
                        0,
                        1,
                      ],
                    },
                  ],
                },
              }),
            },
          },
        ],
        { session, returnDocument: 'after', updatePipeline: true },
      )
      .lean()
      .exec();
    if (node && segment) {
      await this.agents.updateOne(
        {
          _id: segment.agentId,
          nodeAliases: {
            $elemMatch: { nodeId, coordinates: { $exists: true } },
          },
        },
        { $set: { 'nodeAliases.$.coordinates': segment.coordinates } },
        { session },
      );
    }
    return node;
  }

  async setManagedNodes(
    agentId: string,
    nodeIds: string[],
    session: ClientSession,
    removed: string[] = [],
    added: string[] = [],
  ) {
    const unset = Object.fromEntries(
      removed.flatMap((id) => [
        [`lastSubmissions.${id}`, 1] as const,
        [`nodeMonitoringSince.${id}`, 1] as const,
        [`draftCoverage.${id}`, 1] as const,
        [`draftFreeFlowSpeeds.${id}`, 1] as const,
      ]),
    );
    if (!nodeIds.length) unset.apiKeyHash = 1;
    await this.agents.updateOne(
      { _id: agentId },
      {
        $set: { managedNodes: nodeIds, ...monitoringFields(added, new Date()) },
        ...(Object.keys(unset).length > 0 && { $unset: unset }),
        ...(removed.length > 0 && {
          $pull: {
            nodeAliases: { nodeId: { $in: removed } },
            connections: {
              $or: [{ source: { $in: removed } }, { target: { $in: removed } }],
            },
          },
        }),
      },
      { session },
    );
  }

  async removeOwnedAgents(ownerId: string, session: ClientSession) {
    const agents = await this.agents
      .find({ ownerId }, { _id: 0, managedNodes: 1 })
      .session(session)
      .lean()
      .exec();
    await this.agents.deleteMany({ ownerId }, { session });
    await this.removeOrphanedNodes(
      agents.flatMap(({ managedNodes }) => managedNodes),
      session,
    );
  }

  async applyDraftCoverage(
    coverage: Record<string, string[]> | undefined,
    session: ClientSession,
  ) {
    if (!coverage || !Object.keys(coverage).length) return;
    await this.nodes.bulkWrite(
      Object.entries(coverage).map(([_id, cells]) => ({
        updateOne: {
          filter: { _id },
          update: { $addToSet: { h3Cells: { $each: cells } } },
        },
      })),
      { session },
    );
  }

  async unregister(
    agentId: string,
    ownerId: string | undefined,
    session: ClientSession,
  ) {
    const agent = await this.agents
      .findOneAndDelete({ _id: agentId, ...(ownerId && { ownerId }) })
      .session(session)
      .lean()
      .exec();
    if (!agent) return false;

    await this.removeOrphanedNodes(agent.managedNodes, session);
    return true;
  }

  async removeOrphanedNodes(nodeIds: string[], session: ClientSession) {
    if (nodeIds.length === 0) return;
    const orphanedNodes = new Set(nodeIds);
    const managers = this.agents
      .find(
        { managedNodes: { $in: [...orphanedNodes] } },
        { managedNodes: 1, _id: 0 },
      )
      .session(session)
      .lean()
      .cursor();
    try {
      for await (const manager of managers) {
        for (const nodeId of manager.managedNodes) {
          orphanedNodes.delete(nodeId);
        }
        if (orphanedNodes.size === 0) break;
      }
    } finally {
      await managers.close();
    }

    if (orphanedNodes.size > 0) {
      await this.nodes.deleteMany(
        { _id: { $in: [...orphanedNodes] } },
        { session },
      );
    }
  }
}
