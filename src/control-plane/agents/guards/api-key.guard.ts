import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  type Type,
  Inject,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { MACHINE_API } from '../../rate-limit/rate-limit.metadata.js';
import { AgentAuthService } from '../agent-auth.service.js';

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
    @Inject(AgentAuthService) private readonly auth: AgentAuthService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<MachineRequest>();
    const { apiKeyHash, agentId, managedNodeIds } =
      await this.auth.authenticate(
        request.headers['x-api-key'],
        request.headers['x-schema-version'],
      );
    Object.assign(request, { apiKeyHash, agentId, managedNodeIds });
    return true;
  }
}
