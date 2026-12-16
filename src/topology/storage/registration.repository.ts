import { postgresFor } from '../../storage/postgres-storage.js';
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
  defaultLocalTrainingBuckets,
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
export class RegistrationRepository implements OnModuleInit {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(AgentEntity.name) private readonly agents: Model<AgentEntity>,
    @InjectModel(NodeEntity.name) private readonly nodes: Model<NodeEntity>,
  ) {}

  async onModuleInit() {
    await Promise.all([this.agents.init(), this.nodes.init()]);
    await postgresFor(this.connection).query(
      `
      INSERT INTO topology_locks (id, version) VALUES ($1, 0)
      ON CONFLICT (id) DO NOTHING
    `,
      [GRAPH_LOCK_ID],
    );
  }

  async mutateGraph<T>(operation: (session: ClientSession) => Promise<T>) {
    return this.transact(async (session) => {
      // Updating the lock row also makes a competing serializable transaction
      // retry with a fresh snapshot before it reads the graph.
      const rows = await postgresFor(this.connection).query(
        `
        UPDATE topology_locks
        SET version = version + 1
        WHERE id = $1 RETURNING id
      `,
        [GRAPH_LOCK_ID],
        session,
      );
      if (!rows.length)
        throw new Error('Topology transaction lock is missing.');
      return operation(session);
    });
  }

  async transact<T>(operation: (session: ClientSession) => Promise<T>) {
    return this.connection.transaction(operation);
  }

  async transactIngestion<T>(
    agentId: string,
    operation: (session: ClientSession) => Promise<T>,
  ) {
    return this.transact(async (session) => {
      const storage = postgresFor(this.connection);
      await storage.query(
        'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
        [],
        session,
      );
      // Acquire the agent lock before taking the snapshot used to check assignments.
      await storage.query(
        'SELECT id FROM agents WHERE id = $1 FOR UPDATE',
        [agentId],
        session,
      );
      return operation(session);
    });
  }

  async findCandidates(cells: string[], session: ClientSession) {
    return this.nodes
      .find({ h3Cells: { $in: cells } }, { _id: 1, h3Cells: 1 })
      .session(session)
      .lean<Pick<NodeEntity, '_id' | 'h3Cells'>[]>()
      .exec();
  }

  async findActiveAgentForRegistration(
    agentId: string,
    session: ClientSession,
    apiKeyHash?: string,
  ) {
    await postgresFor(this.connection).query(
      'SELECT id FROM agents WHERE id = $1 FOR UPDATE',
      [agentId],
      session,
    );
    return this.findActiveAgent(agentId, session, apiKeyHash);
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
    return this.transact(async (session) => {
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
        shareNodeData: agent.shareNodeData ?? agent.flMode !== 'PRIVATE',
        localTrainingEpochs:
          agent.localTrainingEpochs ?? DEFAULT_LOCAL_TRAINING_EPOCHS,
        localTrainingCron:
          agent.localTrainingCron ?? DEFAULT_LOCAL_TRAINING_CRON,
        autoLocalTrainEnabled: agent.autoLocalTrainEnabled ?? true,
        localTraining: {
          ...defaultLocalTrainingBuckets(agent.modelId),
          ...agent.localTraining,
        },
        schemaVersion: agent.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
        ...(agent.modelId && { modelId: agent.modelId }),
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
    });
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
        ownerId: 1,
        managedNodes: 1,
        modelId: 1,
        status: 1,
        flMode: 1,
        shareNodeData: 1,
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
    const previous = await this.nodes
      .findById(nodeId)
      .session(session)
      .lean()
      .exec();
    if (!previous) return null;
    const cells = segment && new Set(segment.h3Cells);
    const node = await this.nodes
      .findOneAndUpdate(
        { _id: nodeId },
        {
          $set: {
            ...metadata,
            ...(segment && {
              coordinates: segment.coordinates,
              h3Cells: shared
                ? [
                    ...segment.h3Cells,
                    ...previous.h3Cells.filter((cell) => !cells?.has(cell)),
                  ]
                : segment.h3Cells,
            }),
            ...(metadata.freeFlowSpeed !== undefined && {
              freeFlowNeedsReview: false,
              freeFlowVersion:
                (previous.freeFlowVersion ?? 1) +
                Number(previous.freeFlowSpeed !== metadata.freeFlowSpeed),
            }),
          },
        },
        { session, returnDocument: 'after' },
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
      .find({ ownerId }, { _id: 1, managedNodes: 1 })
      .session(session)
      .lean()
      .exec();
    await this.agents.deleteMany({ ownerId }, { session });
    await this.removeOrphanedNodes(
      agents.flatMap(({ managedNodes }) => managedNodes),
      session,
    );
    return agents.map(({ _id }) => _id);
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
    ownerId: string,
    session: ClientSession,
  ) {
    const agent = await this.agents
      .findOneAndDelete({ _id: agentId, ownerId })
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
