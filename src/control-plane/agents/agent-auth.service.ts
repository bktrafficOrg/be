import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { verify } from 'argon2';
import { schemaVersionSchema } from '../../common/schema-version.js';
import { uuid } from '../../common/uuid.schema.js';
import { AgentRepository } from './agent.repository.js';
import { hashApiKey, matchesApiKeyHash } from './api-key.js';

@Injectable()
export class AgentAuthService {
  constructor(
    @Inject(AgentRepository) private readonly agents: AgentRepository,
  ) {}

  async requireCurrentKey(agentId: string, apiKeyHash: string) {
    const agent = await this.agents.findCredentials(agentId);
    if (!agent?.ownerId || !agent.apiKeyHash ||
        !matchesApiKeyHash(apiKeyHash, agent.apiKeyHash)) {
      throw new UnauthorizedException('Invalid API key.');
    }
  }

  async reportSchemaVersion(agentId: string, apiKeyHash: string, versionHeader: unknown) {
    const schemaVersion = schemaVersionSchema.safeParse(versionHeader);
    if (schemaVersion.success) {
      await this.agents.reportSchemaVersion(agentId, apiKeyHash, schemaVersion.data);
    }
  }

  async authenticate(key: unknown, versionHeader?: unknown) {
    const invalidKey = () => new UnauthorizedException('Invalid API key.');
    if (typeof key !== 'string') throw invalidKey();
    const match = /^bktraffic_agent_([a-f0-9-]{36})\.([a-zA-Z0-9_-]{43})$/.exec(
      key,
    );
    if (!match || !uuid.safeParse(match[1]).success) throw invalidKey();

    let agent = await this.agents.findCredentials(match[1]);
    if (!agent?.ownerId || !agent.apiKeyHash) throw invalidKey();

    const digest = hashApiKey(key);
    if (agent.apiKeyHash.startsWith('$argon2')) {
      if (!(await verify(agent.apiKeyHash, key))) throw invalidKey();
      await this.agents.upgradeApiKeyHash(agent._id, agent.apiKeyHash, digest);
      // Recheck the key and scope after the asynchronous legacy verification.
      agent = await this.agents.findCredentials(match[1]);
    }
    if (
      !agent?.ownerId ||
      !agent.apiKeyHash ||
      !matchesApiKeyHash(digest, agent.apiKeyHash)
    ) {
      throw invalidKey();
    }

    await this.reportSchemaVersion(agent._id, digest, versionHeader);

    return {
      apiKeyHash: digest,
      agentId: agent._id,
      managedNodeIds: agent.managedNodes,
      flMode: agent.flMode ?? 'PUBLIC',
    };
  }
}
