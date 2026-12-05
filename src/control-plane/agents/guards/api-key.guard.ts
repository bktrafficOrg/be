import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  type Type,
  Inject,
  Injectable,
  SetMetadata,
  UseGuards,
  UnauthorizedException,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { verify } from 'argon2';
import type { Request } from 'express';
import { uuid } from '../../../common/uuid.schema.js';
import { MACHINE_API } from '../../rate-limit/rate-limit.metadata.js';
import { AgentRepository } from '../agent.repository.js';
import { hashApiKey, matchesApiKeyHash } from '../api-key.js';

export type MachineRequest = Request & {
  agentId: string;
  managedNodeIds: string[];
  apiKeyHash: string;
};

export function MachineApi(...guards: Type<CanActivate>[]) {
  return applyDecorators(
    SetMetadata(MACHINE_API, true),
    UseGuards(ThrottlerGuard, ApiKeyGuard, ...guards),
  );
}

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    @Inject(AgentRepository) private readonly agents: AgentRepository,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<MachineRequest>();
    const key = request.headers['x-api-key'];
    if (typeof key !== 'string')
      throw new UnauthorizedException('Invalid API key.');
    const match = /^bktraffic_agent_([a-f0-9-]{36})\.([a-zA-Z0-9_-]{43})$/.exec(
      key,
    );
    if (!match || !uuid.safeParse(match[1]).success) {
      throw new UnauthorizedException('Invalid API key.');
    }
    const agent = await this.agents.findCredentials(match[1]);
    if (!agent?.ownerId || !agent.apiKeyHash) {
      throw new UnauthorizedException('Invalid API key.');
    }

    const digest = hashApiKey(key);
    if (agent.apiKeyHash.startsWith('$argon2')) {
      if (!(await verify(agent.apiKeyHash, key))) {
        throw new UnauthorizedException('Invalid API key.');
      }
      await this.agents.upgradeApiKeyHash(agent._id, agent.apiKeyHash, digest);
    } else if (!matchesApiKeyHash(digest, agent.apiKeyHash)) {
      throw new UnauthorizedException('Invalid API key.');
    }

    request.apiKeyHash = digest;
    request.agentId = agent._id;
    request.managedNodeIds = agent.managedNodes;
    return true;
  }
}
