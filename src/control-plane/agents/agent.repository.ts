import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model } from 'mongoose';
import {
  AgentEntity,
  AgentStatus,
  activeAgentStatuses,
} from './entities/agent.entity.js';

@Injectable()
export class AgentRepository {
  constructor(
    @InjectModel(AgentEntity.name) private readonly agents: Model<AgentEntity>,
  ) {}

  findCredentials(agentId: string) {
    return this.agents
      .findOne({ _id: agentId, status: { $in: activeAgentStatuses } })
      .select({ _id: 1, ownerId: 1, apiKeyHash: 1, managedNodes: 1 })
      .lean()
      .exec();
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
        status: { $in: activeAgentStatuses },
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

  countActive(ownerId: string, session: ClientSession) {
    return this.agents
      .countDocuments({ ownerId, status: { $in: activeAgentStatuses } })
      .session(session)
      .exec();
  }

  async createAgent(
    agent: Required<Pick<AgentEntity, '_id' | 'ownerId' | 'apiKeyHash'>>,
    session: ClientSession,
  ) {
    await new this.agents({
      ...agent,
      status: AgentStatus.OFFLINE,
      managedNodes: [],
    }).save({ session });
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
        $or: [{ status: AgentStatus.REVOKED }, { status: { $exists: false } }],
      },
      { $set: { ownerId, apiKeyHash, status: AgentStatus.OFFLINE } },
      { session },
    );
    return result.matchedCount === 1;
  }

  async revokeOwnedAgents(ownerId: string, session: ClientSession) {
    const result = await this.agents.updateMany(
      { ownerId, status: { $in: activeAgentStatuses } },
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
  ) {
    // Write the same agent document as suspension and deletion to serialize access changes.
    const result = await this.agents.updateOne(
      {
        _id: agentId,
        status: { $in: activeAgentStatuses },
        managedNodes: { $all: nodeIds },
        ...(apiKeyHash && { apiKeyHash }),
      },
      { $inc: { submissionVersion: 1 } },
      { session, timestamps: false },
    );
    return result.matchedCount === 1;
  }
}
