import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { enforceModelNodeLimit, modelCheckpointSchema } from '../../common/traffic-model.js';
import { DEFAULT_SCHEMA_VERSION } from '../../common/schema-version.js';
import { applicationConfig } from '../../config/application.config.js';
import type {
  DraftAgentDto,
  DraftNodeDto,
  ProvisionAgentDto,
  RegisterAgentRoutesDto,
} from '../../topology/dto/register.dto.js';
import { TopologyPlanner } from '../../topology/topology-planner.js';
import type { NodeEntity } from '../../topology/entities/node.entity.js';
import { agentHealth } from './agent-health.js';
import { buildAgentTopology } from './agent-topology.js';
import { OnEvent } from '@nestjs/event-emitter';
import type { ClientSession } from 'mongoose';
import { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import {
  activeAgentStatuses,
  DEFAULT_LOCAL_TRAINING_EPOCHS,
  DEFAULT_LOCAL_TRAINING_CRON,
  DEFAULT_LOCAL_TRAINING_BUCKETS,
  type AgentEntity,
  type AgentNodeAlias,
  AgentStatus,
} from './entities/agent.entity.js';
import type { AgentConfigDto } from './agent-config.dto.js';
import { AgentCommandRepository } from './agent-command.repository.js';
import type { AgentCommand, CommandAckDto } from './agent-command.dto.js';
import { AgentRepository } from './agent.repository.js';
import { AgentLeaseService } from './agent-lease.service.js';
import { AuditService } from '../audit/audit.service.js';
import { FlRepository } from '../fl/fl.repository.js';
import { generateApiKey, hashApiKey } from './api-key.js';
import type { HumanPrincipal } from '../identity/guards/human-auth.guard.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { IdentityRepository } from '../identity/identity.repository.js';
import { UsersService } from '../identity/users.service.js';
import {
  USER_SUSPENDED,
  type UserSuspended,
} from '../identity/user-suspended.event.js';

import type { LocalTrainingMetricsReport, TrainingMetricsReport } from './training-metrics.js';

function nextNodeAliasId(aliases: AgentNodeAlias[], start: number) {
  const ids = new Set(aliases.map(({ id }) => id));
  while (ids.has(`node_${start}`)) start++;
  return `node_${start}`;
}

function setNodeName(
  aliases: AgentNodeAlias[],
  nodeId: string,
  name: string,
  start: number,
) {
  const index = aliases.findLastIndex((alias) => alias.nodeId === nodeId);
  if (index >= 0) {
    aliases[index] = { ...aliases[index], name };
  } else {
    aliases.push({ id: nextNodeAliasId(aliases, start), nodeId, name });
  }
}

@Injectable()
export class AgentService {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(TopologyPlanner) private readonly planner: TopologyPlanner,
    @Inject(RegistrationRepository)
    private readonly graph: RegistrationRepository,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @Inject(IdentityRepository) private readonly identities: IdentityRepository,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(FlRepository) private readonly flServers: FlRepository,
    @Inject(AgentCommandRepository) private readonly commands: AgentCommandRepository,
    @Inject(AgentLeaseService) private readonly leases: AgentLeaseService,
  ) {}

  private summary(agent: AgentEntity, now: number, includeNodes = false) {
    const { status, signalStatus, lastSeenAt, lastSubmissionAt, nodes } =
      this.health(agent, now);
    return {
      agentId: agent._id,
      ownerId: agent.ownerId ?? null,
      ...(agent.name && { name: agent.name }),
      ...(agent.description && { description: agent.description }),
      status: agent.status ?? AgentStatus.REVOKED,
      nodeCount: agent.managedNodes.length,
      ...(agent.modelId && { modelId: agent.modelId }),
      schemaVersion: agent.schemaVersion ?? DEFAULT_SCHEMA_VERSION,
      flSchemaVersion: modelCheckpointSchema(agent.modelId),
      flMode: agent.flMode ?? 'PUBLIC',
      shareNodeData: agent.shareNodeData ?? agent.flMode !== 'PRIVATE',
      localTrainingEpochs:
        agent.localTrainingEpochs ?? DEFAULT_LOCAL_TRAINING_EPOCHS,
      localTrainingCron: agent.localTrainingCron ?? DEFAULT_LOCAL_TRAINING_CRON,
      autoLocalTrainEnabled: agent.autoLocalTrainEnabled ?? true,
      localTraining: { ...DEFAULT_LOCAL_TRAINING_BUCKETS, ...agent.localTraining },
      setupCompleted: Boolean(
        agent.controlPlaneConnectedAt || lastSubmissionAt,
      ),
      controlPlaneConnectedAt: agent.controlPlaneConnectedAt ?? null,
      signalStatus,
      lastSeenAt,
      ...(includeNodes && {
        latestTrainingMetrics: agent.latestTrainingMetrics ?? null,
        latestFederatedTraining: agent.latestTrainingMetrics ?? null,
        latestLocalTraining: agent.localTrainingHistory?.[0] ?? null,
        localTrainingHistory: agent.localTrainingHistory ?? [],
      }),
      health: { status, lastSubmissionAt, ...(includeNodes && { nodes }) },
    };
  }

  private health(agent: AgentEntity, now: number) {
    return agentHealth(agent, now, {
      signalTimeoutMs: this.config.agentTimeoutMinutes * 60_000,
      nodeSubmissionTimeoutMs: this.config.nodeSubmissionTimeoutMs,
    });
  }

  async list(actor: HumanPrincipal, after?: string) {
    const ownerId = actor.role === UserRole.ADMIN ? undefined : actor.userId;
    const records = await this.agents.list(ownerId, after);
    const now = Date.now();
    const agents = records
      .slice(0, 50)
      .map((agent) => this.summary(agent, now));
    return {
      agents,
      nextCursor: records.length > 50 ? agents[49].agentId : null,
    };
  }

  statistics(actor: HumanPrincipal) {
    return this.graph.transact(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const admin = user.role === UserRole.ADMIN;
      const counters = await this.agents.statistics(
        session,
        admin ? undefined : user._id,
      );
      return {
        ...counters,
        agentQuota: admin ? null : user.agentQuota,
      };
    });
  }

  healthOverview(actor: HumanPrincipal) {
    return this.countHealth(actor.userId);
  }

  async countHealth(ownerId?: string, session?: ClientSession) {
    const counts = {
      HEALTHY: 0,
      DEGRADED: 0,
      DISCONNECTED: 0,
      WAITING: 0,
      INACTIVE: 0,
      UNCONFIGURED: 0,
      NOT_SHARED: 0,
    };
    const now = Date.now();
    const agents = this.agents.healthRecords(ownerId, session);
    try {
      for await (const agent of agents)
        counts[this.health(agent, now).status] += 1;
    } finally {
      await agents.close();
    }
    return counts;
  }

  async getSummary(agentId: string, actor: HumanPrincipal) {
    const ownerId = actor.role === UserRole.ADMIN ? undefined : actor.userId;
    const agent = await this.agents.findSummary(agentId, ownerId);
    if (!agent) throw new NotFoundException('Agent not found.');
    return this.summary(agent, Date.now(), true);
  }

  async getStatus(agentId: string, actor: HumanPrincipal) {
    const agent = await this.getSummary(agentId, actor);
    const online = agent.signalStatus === 'CONNECTED';
    return {
      agentId,
      status: activeAgentStatuses.includes(agent.status)
        ? online
          ? AgentStatus.ONLINE
          : 'WAITING_FOR_DATA'
        : agent.status,
    };
  }

  async reportTrainingMetrics(
    agentId: string,
    apiKeyHash: string,
    report: TrainingMetricsReport,
  ) {
    await this.agents.saveTrainingMetrics(agentId, apiKeyHash, {
      ...report,
      timestamp: new Date(report.timestamp),
    });
  }

  async reportLocalTrainingMetrics(
    agentId: string,
    apiKeyHash: string,
    report: LocalTrainingMetricsReport,
  ) {
    await this.agents.saveLocalTrainingMetrics(agentId, apiKeyHash, {
      ...report,
      trainedAt: new Date(report.trainedAt),
    });
  }

  async enqueueCommand(agentId: string, command: AgentCommand, actor: HumanPrincipal) {
    const agent = await this.getSummary(agentId, actor);
    if (agent.signalStatus !== 'CONNECTED')
      throw new ConflictException('Agent must be connected to receive commands.');
    return this.commands.enqueue(agentId, command);
  }

  acknowledgeCommand(agentId: string, commandId: string, status: CommandAckDto['status']) {
    return this.commands.acknowledge(agentId, commandId, status);
  }

  async pullMetadata(agentId: string, apiKeyHash: string) {
    const topology = await this.getTopology(agentId, { apiKeyHash });
    return { ...topology, pendingCommands: await this.commands.pending(agentId) };
  }

  async pullTopology(agentId: string, apiKeyHash: string) {
    const graph = await this.getTopology(agentId, { apiKeyHash });
    const servers =
      graph.flMode === 'PRIVATE'
        ? []
        : await this.flServers.eligibleServers(agentId, modelCheckpointSchema(graph.modelId));
    const metadata = new Map(graph.nodes.map((node) => [node.nodeId, node]));
    const nodes = Object.fromEntries(
      Object.entries(graph.topology.nodes).map(([index, node]) => {
        const details = metadata.get(node.id);
        return [
          index,
          {
            ...node,
            coordinates: details?.coordinates ?? [],
            freeFlowSpeed: details?.freeFlowSpeed ?? null,
            freeFlowVersion: details?.freeFlowVersion ?? 1,
          },
        ];
      }),
    );
    return {
      topology: {
        agentId,
        schemaVersion: DEFAULT_SCHEMA_VERSION,
        ...(graph.modelId && { modelId: graph.modelId }),
        flMode: graph.flMode,
        shareNodeData: graph.shareNodeData,
        localTrainingEpochs: graph.localTrainingEpochs,
        localTrainingCron: graph.localTrainingCron,
        autoLocalTrainEnabled: graph.autoLocalTrainEnabled,
        localTraining: graph.localTraining,
        nodes,
        edge_index: graph.topology.edge_index,
        fl_servers: servers.flatMap(({ _id, name, grpcAddr }) =>
          grpcAddr ? [{ id: _id, name, grpc_addr: grpcAddr.trim() }] : [],
        ),
      },
      flServerRevisions: servers.map(
        ({ _id, updatedAt, accessPolicy, whitelistedAgentIds }) => ({
          id: _id,
          updatedAt,
          accessPolicy,
          whitelistedAgentIds,
        }),
      ),
    };
  }

  async getTopology(
    agentId: string,
    auth: HumanPrincipal | { apiKeyHash: string },
  ) {
    const topology = await this.graph.findAgent(
      agentId,
      'role' in auth && auth.role !== UserRole.ADMIN ? auth.userId : undefined,
      false,
      'apiKeyHash' in auth ? auth.apiKeyHash : undefined,
    );
    if (!topology) throw new NotFoundException('Agent not found.');
    const aliases = new Map(
      topology.nodeAliases?.map((node) => [node.nodeId, node]),
    );
    const names = new Map(
      Object.values(topology.topology.nodes).map(({ id, name }) => [id, name]),
    );
    return {
      agentId,
      flMode: topology.flMode,
      shareNodeData: topology.shareNodeData ?? topology.flMode !== 'PRIVATE',
      localTrainingEpochs: topology.localTrainingEpochs,
      localTrainingCron: topology.localTrainingCron,
      autoLocalTrainEnabled: topology.autoLocalTrainEnabled ?? true,
      localTraining: topology.localTraining,
      schemaVersion: topology.schemaVersion,
      modelId: topology.modelId,
      nodes: topology.nodes.map(
        ({
          _id: nodeId,
          coordinates,
          freeFlowSpeed,
          freeFlowVersion,
          freeFlowNeedsReview,
          speedLimit,
          roadClass,
          lengthM,
        }) => {
          const alias = aliases.get(nodeId);
          return {
            nodeId,
            id: alias?.id ?? nodeId,
            name: alias?.name ?? (names.get(nodeId) || nodeId),
            matched: alias?.matched,
            coordinates: alias?.coordinates ?? coordinates,
            freeFlowSpeed:
              topology.draftFreeFlowSpeeds?.[nodeId] ?? freeFlowSpeed ?? null,
            freeFlowVersion: freeFlowVersion ?? 1,
            freeFlowNeedsReview,
            speedLimit,
            roadClass,
            lengthM,
          };
        },
      ),
      connections:
        topology.connections ??
        topology.topology.edge_index[0].map((source, index) => ({
          source: topology.topology.nodes[source].id,
          target:
            topology.topology.nodes[topology.topology.edge_index[1][index]].id,
        })),
      topology: topology.topology,
    };
  }

  async updateRoadMetadata(
    agentId: string,
    nodeId: string,
    {
      path,
      nodeName,
      ...metadata
    }: Partial<
      Pick<NodeEntity, 'freeFlowSpeed' | 'speedLimit' | 'roadClass' | 'lengthM'>
    > & { path?: DraftNodeDto['path']; nodeName?: string },
    actor: HumanPrincipal,
  ) {
    const coverage = path && (await this.planner.prepare({ paths: [path] }));
    return this.graph.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const agent = await this.graph.findAgentForAssignment(
        agentId,
        user.role === UserRole.ADMIN ? undefined : user._id,
        session,
      );
      if (!agent?.managedNodes.includes(nodeId))
        throw new NotFoundException('Node not found for this agent.');
      if (nodeName !== undefined) {
        const aliases = agent.nodeAliases ?? [];
        setNodeName(
          aliases,
          nodeId,
          nodeName,
          agent.managedNodes.indexOf(nodeId),
        );
        await this.agents.setNodeAliases(agentId, aliases, session);
      }
      const node = await this.graph.updateRoadMetadata(
        nodeId,
        metadata,
        session,
        path && coverage
          ? {
              agentId,
              coordinates: path.map(({ lat, lng }) => [lat, lng]),
              h3Cells: coverage[0],
            }
          : undefined,
      );
      if (!node) throw new NotFoundException('Node not found.');
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'NODE_ROAD_METADATA_UPDATED',
          targetId: nodeId,
          metadata: {
            agentId,
            ...metadata,
            ...(path && { path }),
            ...(nodeName !== undefined && { nodeName }),
            freeFlowVersion: node.freeFlowVersion,
          },
        },
        session,
      );
      return nodeName === undefined ? node : Object.assign(node, { nodeName });
    });
  }

  async updateConfig(
    agentId: string,
    patch: AgentConfigDto,
    actor: HumanPrincipal,
  ) {
    return this.graph.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const agent = await this.graph.findAgentForAssignment(
        agentId,
        user.role === UserRole.ADMIN ? undefined : user._id,
        session,
      );
      if (!agent) throw new NotFoundException('Agent not found.');
      if (patch.flMode === 'PUBLIC' && agent.flMode === 'PRIVATE') {
        if (!agent.ownerId || agent.status === AgentStatus.REVOKED)
          throw new ConflictException('Agent must have an active owner.');
        await this.users.requireCurrentRole(agent.ownerId, UserRole.USER, session);
      }
      const { shareNodeData: requestedSharing, ...settings } = patch;
      const shareNodeData =
        requestedSharing ?? agent.shareNodeData ?? (agent.flMode !== 'PRIVATE');
      await this.agents.updateConfig(agentId, { ...settings, shareNodeData }, session);
      return {
        agentId,
        flMode: patch.flMode ?? agent.flMode ?? 'PUBLIC',
        shareNodeData,
        autoLocalTrainEnabled:
          patch.autoLocalTrainEnabled ?? agent.autoLocalTrainEnabled ?? true,
        localTrainingEpochs:
          patch.localTrainingEpochs ??
          agent.localTrainingEpochs ??
          DEFAULT_LOCAL_TRAINING_EPOCHS,
        localTraining: {
          enforceMinBuckets:
            patch.localTraining?.enforceMinBuckets ??
            agent.localTraining?.enforceMinBuckets ??
            DEFAULT_LOCAL_TRAINING_BUCKETS.enforceMinBuckets,
          minTrainingBuckets:
            patch.localTraining?.minTrainingBuckets ??
            agent.localTraining?.minTrainingBuckets ??
            DEFAULT_LOCAL_TRAINING_BUCKETS.minTrainingBuckets,
        },
        localTrainingCron:
          patch.localTrainingCron ??
          agent.localTrainingCron ??
          DEFAULT_LOCAL_TRAINING_CRON,
      };
    });
  }

  createDraft(actor: HumanPrincipal, payload: DraftAgentDto) {
    return this.graph.mutateGraph(async (session) => {
      if (await this.agents.hasName(actor.userId, payload.name, session)) {
        throw new ConflictException({
          code: 'AGENT_NAME_TAKEN',
          message: 'An agent already uses this name.',
        });
      }
      await this.requireAgentQuota(actor.userId, session, actor.authVersion);
      const agentId = randomUUID();
      await this.agents.createDraft(
        {
          _id: agentId,
          ownerId: actor.userId,
          ...payload,
          shareNodeData: payload.shareNodeData ?? payload.flMode !== 'PRIVATE',
        },
        session,
      );
      await this.auditDraft(actor, 'AGENT_DRAFT_CREATED', agentId, session);
      return { agentId, status: AgentStatus.DRAFT };
    });
  }

  async addDraftNode(
    agentId: string,
    actor: HumanPrincipal,
    { name, path, freeFlowSpeed }: DraftNodeDto,
  ) {
    const payload = { paths: [path] };
    const coverage = await this.planner.prepare(payload);
    return this.graph.mutateGraph(async (session) => {
      const agent = await this.requireDraft(agentId, actor, session);
      const plan = await this.planner.match(payload, coverage, session, true);
      const nodeId = plan.pathNodeIds[0];
      enforceModelNodeLimit(agent.modelId, new Set([...agent.managedNodes, nodeId]).size);
      if (agent.managedNodes.includes(nodeId))
        throw new ConflictException(
          'This node is already assigned to the draft.',
        );

      const alias = {
        id: nextNodeAliasId(agent.nodeAliases ?? [], agent.managedNodes.length),
        name,
        nodeId,
        matched: plan.newNodes.length === 0,
      };
      if (!alias.matched && freeFlowSpeed !== undefined)
        plan.newNodes[0].freeFlowSpeed = freeFlowSpeed;
      await this.graph.saveNodeCoverage(
        { ...plan, extendedNodes: new Map() },
        session,
      );
      await this.agents.addDraftNode(
        agentId,
        {
          ...alias,
          // A matched node keeps its original geometry in the shared graph.
          ...(alias.matched && {
            coordinates: path.map(({ lat, lng }): [number, number] => [
              lat,
              lng,
            ]),
          }),
        },
        {
          cells: plan.extendedNodes.get(nodeId),
          freeFlowSpeed: alias.matched ? freeFlowSpeed : undefined,
        },
        session,
      );
      await this.auditDraft(actor, 'AGENT_DRAFT_NODE_ADDED', agentId, session);
      return alias;
    });
  }

  async removeDraftNode(
    agentId: string,
    nodeId: string,
    actor: HumanPrincipal,
  ) {
    await this.graph.mutateGraph(async (session) => {
      const agent = await this.requireDraft(agentId, actor, session);
      if (!agent.managedNodes.includes(nodeId)) return;
      await this.graph.setManagedNodes(
        agentId,
        agent.managedNodes.filter((id) => id !== nodeId),
        session,
        [nodeId],
      );
      await this.graph.removeOrphanedNodes([nodeId], session);
      await this.auditDraft(
        actor,
        'AGENT_DRAFT_NODE_REMOVED',
        agentId,
        session,
      );
    });
  }

  changeSetupConnection(
    agentId: string,
    actor: HumanPrincipal,
    edge: { source: string; target: string; twoWay?: boolean },
    remove = false,
  ) {
    return this.graph.mutateGraph(async (session) => {
      const agent = await this.requireSetupAgent(agentId, actor, session);
      const { source, target, twoWay } = edge;
      if (
        !agent.managedNodes.includes(source) ||
        !agent.managedNodes.includes(target)
      ) {
        throw new NotFoundException(
          'Both connection endpoints must belong to the agent.',
        );
      }
      const matches = (
        entry: { source: string; target: string },
        from: string,
        to: string,
      ) => entry.source === from && entry.target === to;
      const topology = buildAgentTopology(
        agent.managedNodes,
        agent.nodeAliases,
        agent.connections,
        agent.topology,
      );
      const current =
        agent.connections ??
        topology.edge_index[0].map((source, index) => ({
          source: topology.nodes[source].id,
          target: topology.nodes[topology.edge_index[1][index]].id,
        }));
      const next = remove
        ? current.filter((entry) => !matches(entry, source, target))
        : [...current];
      if (!remove) {
        if (!next.some((entry) => matches(entry, source, target)))
          next.push({ source, target });
        if (twoWay && !next.some((entry) => matches(entry, target, source)))
          next.push({ source: target, target: source });
        if (next.length > 2000)
          throw new ConflictException('Connection limit reached.');
      }
      if (next.length !== current.length) {
        await this.agents.setSetupConnections(agentId, next, session);
        await this.auditDraft(
          actor,
          agent.status === AgentStatus.DRAFT
            ? 'AGENT_DRAFT_CONNECTIONS_UPDATED'
            : 'AGENT_SETUP_CONNECTIONS_UPDATED',
          agentId,
          session,
        );
      }
      return { connections: next };
    });
  }

  activateDraft(agentId: string, actor: HumanPrincipal) {
    return this.graph.mutateGraph(async (session) => {
      const agent = await this.requireDraft(agentId, actor, session);
      if (!agent.managedNodes.length)
        throw new ConflictException(
          'Add at least one node before activating the agent.',
        );
      enforceModelNodeLimit(agent.modelId, agent.managedNodes.length);
      const apiKey = generateApiKey(agentId);
      await this.graph.applyDraftCoverage(agent.draftCoverage, session);
      for (const [nodeId, freeFlowSpeed] of Object.entries(
        agent.draftFreeFlowSpeeds ?? {},
      )) {
        await this.graph.updateRoadMetadata(nodeId, { freeFlowSpeed }, session);
      }
      await this.agents.activateDraft(agentId, hashApiKey(apiKey), session);
      await this.auditDraft(actor, 'AGENT_PROVISIONED', agentId, session);
      return {
        agentId,
        apiKey,
        managedNodes: agent.managedNodes,
        connections: agent.connections ?? [],
        topology: buildAgentTopology(
          agent.managedNodes,
          agent.nodeAliases,
          agent.connections,
          agent.topology,
        ),
        status: 'WAITING_FOR_DATA',
      };
    });
  }

  async cancelDraft(agentId: string, actor: HumanPrincipal) {
    await this.graph.mutateGraph(async (session) => {
      await this.requireDraft(agentId, actor, session);
      await this.graph.unregister(agentId, actor.userId, session);
      await this.auditDraft(actor, 'AGENT_REMOVED', agentId, session);
    });
    await this.leases.forceRelease(agentId);
  }

  private async requireDraft(
    agentId: string,
    actor: HumanPrincipal,
    session: ClientSession,
  ) {
    const agent = await this.requireOwnedAgent(agentId, actor, session);
    if (agent.status !== AgentStatus.DRAFT)
      throw new ConflictException('This agent is no longer a draft.');
    return agent;
  }

  private async requireSetupAgent(
    agentId: string,
    actor: HumanPrincipal,
    session: ClientSession,
  ) {
    const agent = await this.requireOwnedAgent(agentId, actor, session);
    if (
      agent.status !== AgentStatus.DRAFT &&
      (!activeAgentStatuses.includes(agent.status) ||
        this.health(agent, Date.now()).lastSubmissionAt)
    ) {
      throw new ConflictException('This agent is no longer in setup.');
    }
    return agent;
  }

  private async requireOwnedAgent(
    agentId: string,
    actor: HumanPrincipal,
    session: ClientSession,
  ) {
    await this.users.requireCurrentRole(
      actor.userId,
      UserRole.USER,
      session,
      actor.authVersion,
    );
    const agent = await this.graph.findAgentForAssignment(
      agentId,
      actor.userId,
      session,
    );
    if (!agent) throw new NotFoundException('Agent not found.');
    return agent;
  }

  private auditDraft(
    actor: HumanPrincipal,
    action: string,
    agentId: string,
    session: ClientSession,
  ) {
    return this.audit.append(
      {
        actorId: actor.userId,
        actorType: ActorType.HUMAN,
        action,
        targetId: agentId,
      },
      session,
    );
  }

  async setEnabled(agentId: string, enabled: boolean, actor: HumanPrincipal) {
    const result = await this.graph.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion)
        throw new UnauthorizedException();
      const ownerId = user.role === UserRole.ADMIN ? undefined : user._id;
      const agent = await this.graph.findAgentForAssignment(
        agentId,
        ownerId,
        session,
      );
      if (!agent) throw new NotFoundException('Agent not found.');
      if (
        !agent.status ||
        agent.status === AgentStatus.REVOKED ||
        agent.status === AgentStatus.DRAFT
      ) {
        throw new ConflictException('This agent cannot be resumed or paused.');
      }
      const status = enabled
        ? agent.status === AgentStatus.PAUSED
          ? AgentStatus.OFFLINE
          : agent.status
        : AgentStatus.PAUSED;
      if (status !== agent.status) {
        await this.agents.setStatus(agentId, status, session);
        await this.audit.append(
          {
            actorId: user._id,
            actorType: ActorType.HUMAN,
            action: enabled ? 'AGENT_RESUMED' : 'AGENT_PAUSED',
            targetId: agentId,
            metadata: { previousStatus: agent.status },
          },
          session,
        );
      }
      return { agentId, status };
    });
    if (!enabled) await this.leases.forceRelease(agentId);
    return result;
  }

  async provision(actor: HumanPrincipal, payload: ProvisionAgentDto) {
    const cells = await this.planner.prepare(payload);
    return this.graph.mutateGraph(async (session) => {
      await this.requireAgentQuota(actor.userId, session, actor.authVersion);
      const plan = await this.planner.match(payload, cells, session);
      const { nodeIds, pathNodeIds, newNodes, extendedNodes } = plan;
      enforceModelNodeLimit(payload.modelId, nodeIds.length);
      const nodeAliases = payload.aliases.map((alias, index) => ({
        ...alias,
        nodeId: pathNodeIds[index],
      }));
      const connections = new Map<string, { source: string; target: string }>();
      for (const edge of payload.connections) {
        const source = pathNodeIds[edge.source];
        const target = pathNodeIds[edge.target];
        if (source !== target)
          connections.set(`${source}:${target}`, { source, target });
      }
      const agentId = randomUUID();
      const apiKey = generateApiKey(agentId);
      await this.graph.saveNodeCoverage(plan, session);
      await this.agents.createAgent(
        {
          _id: agentId,
          ownerId: actor.userId,
          apiKeyHash: hashApiKey(apiKey),
          managedNodes: nodeIds,
          name: payload.name,
          description: payload.description,
          flMode: payload.flMode,
          modelId: payload.modelId,
          shareNodeData: payload.shareNodeData ?? payload.flMode !== 'PRIVATE',
          localTrainingEpochs: payload.localTrainingEpochs,
          ...(connections.size && { connections: [...connections.values()] }),
          ...(nodeAliases.length && { nodeAliases }),
        },
        session,
      );
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'AGENT_PROVISIONED',
          targetId: agentId,
          metadata: {
            nodeCount: nodeIds.length,
            addedNodes: newNodes.length,
            extendedNodes: extendedNodes.size,
          },
        },
        session,
      );
      return { agentId, apiKey, managedNodes: nodeIds };
    });
  }

  async registerPaths(
    agentId: string,
    actor: HumanPrincipal,
    routes: RegisterAgentRoutesDto,
  ) {
    const paths = routes.map(({ path }) => path);
    const payload = { paths };
    const cells = await this.planner.prepare(payload);
    return this.graph.mutateGraph(async (session) => {
      await this.users.requireCurrentRole(
        actor.userId,
        UserRole.USER,
        session,
        actor.authVersion,
      );
      const agent = await this.graph.findAgentForAssignment(
        agentId,
        actor.userId,
        session,
      );
      if (!agent) throw new NotFoundException('Agent not found.');
      if (!activeAgentStatuses.includes(agent.status)) {
        throw new ConflictException(
          'Resume the agent before registering routes.',
        );
      }
      const plan = await this.planner.match(payload, cells, session);
      enforceModelNodeLimit(agent.modelId, new Set([...agent.managedNodes, ...plan.nodeIds]).size);
      const newNodes = new Map(plan.newNodes.map((node) => [node._id, node]));
      const aliases = agent.nodeAliases ?? [];
      let namesChanged = false;
      for (const [index, { nodeName, freeFlowSpeed }] of routes.entries()) {
        const nodeId = plan.pathNodeIds[index];
        if (nodeName !== undefined) {
          setNodeName(aliases, nodeId, nodeName, agent.managedNodes.length);
          namesChanged = true;
        }
        if (freeFlowSpeed !== undefined) {
          const node = newNodes.get(nodeId);
          if (node) node.freeFlowSpeed = freeFlowSpeed;
          else
            await this.graph.updateRoadMetadata(
              nodeId,
              { freeFlowSpeed },
              session,
            );
        }
      }
      const apiKey =
        agent.managedNodes.length === 0 ? generateApiKey(agentId) : undefined;
      const managedNodes = await this.graph.saveRegistration(
        agentId,
        plan,
        session,
        {
          activationHash: apiKey && hashApiKey(apiKey),
          previousNodes: agent.managedNodes,
        },
      );
      if (namesChanged)
        await this.agents.setNodeAliases(agentId, aliases, session);
      await this.audit.append(
        {
          actorId: actor.userId,
          actorType: ActorType.HUMAN,
          action: 'TOPOLOGY_REGISTERED',
          targetId: agentId,
          metadata: {
            addedNodes: plan.newNodes.length,
            extendedNodes: plan.extendedNodes.size,
            pathCount: payload.paths.length,
            issuedKey: Boolean(apiKey),
          },
        },
        session,
      );
      return { agentId, managedNodes, ...(apiKey && { apiKey }) };
    });
  }

  async rotateKey(agentId: string, actor: HumanPrincipal) {
    const apiKey = generateApiKey(agentId);
    const apiKeyHash = hashApiKey(apiKey);
    await this.graph.mutateGraph(async (session) => {
      const user = await this.identities.findActiveUser(actor.userId, session);
      if (!user || user.authVersion !== actor.authVersion) {
        throw new UnauthorizedException();
      }
      const ownerId = user.role === UserRole.ADMIN ? undefined : user._id;
      if (
        !(await this.agents.replaceKey(agentId, ownerId, apiKeyHash, session))
      ) {
        throw new NotFoundException('Active agent not found.');
      }
      await this.audit.append(
        {
          actorId: user._id,
          actorType: ActorType.HUMAN,
          action: 'AGENT_KEY_ROTATED',
          targetId: agentId,
        },
        session,
      );
    });
    await this.leases.forceRelease(agentId);
    return { agentId, apiKey };
  }

  async enrollLegacyAgent(actorId: string, ownerId: string, agentId: string) {
    const apiKey = generateApiKey(agentId);
    const apiKeyHash = hashApiKey(apiKey);
    await this.graph.mutateGraph(async (session) => {
      await this.users.requireCurrentRole(actorId, UserRole.ADMIN, session);
      await this.requireAgentQuota(ownerId, session);
      if (
        !(await this.agents.enrollLegacyAgent(
          agentId,
          ownerId,
          apiKeyHash,
          session,
        ))
      ) {
        throw new NotFoundException('Unenrolled legacy agent not found.');
      }
      await this.audit.append(
        {
          actorId,
          actorType: ActorType.HUMAN,
          action: 'LEGACY_AGENT_ENROLLED',
          targetId: agentId,
          metadata: { ownerId },
        },
        session,
      );
    });
    return { agentId, apiKey };
  }

  @OnEvent(USER_SUSPENDED, { suppressErrors: false })
  async revokeAgents({ ownerId, actorId, session, revokedAgentIds }: UserSuspended) {
    const agentIds = await this.agents.revokeOwnedAgents(ownerId, session);
    await this.audit.append(
      {
        actorId,
        actorType: ActorType.HUMAN,
        action: 'AGENTS_REVOKED',
        targetId: ownerId,
        metadata: { revokedCount: agentIds.length },
      },
      session,
    );
    revokedAgentIds.push(...agentIds);
  }

  private async requireAgentQuota(
    ownerId: string,
    session: ClientSession,
    authVersion?: number,
  ) {
    const owner = await this.users.requireCurrentRole(
      ownerId,
      UserRole.USER,
      session,
      authVersion,
    );
    const used = await this.agents.countTowardQuota(ownerId, session);
    if (used >= owner.agentQuota)
      throw new ForbiddenException({
        code: 'AGENT_QUOTA_EXCEEDED',
        message: `Agent quota reached (${used}/${owner.agentQuota}). Purchase more Agent slots to continue.`,
        usedAgents: used,
        agentQuota: owner.agentQuota,
      });
  }
}
