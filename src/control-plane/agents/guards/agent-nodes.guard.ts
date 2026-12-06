import {
  Inject,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import {
  HumanAuthGuard,
  type HumanRequest,
} from '../../identity/guards/human-auth.guard.js';
import { ApiKeyGuard, type MachineRequest } from './api-key.guard.js';

export type AgentNodesRequest = HumanRequest & MachineRequest;

@Injectable()
export class AgentNodesGuard implements CanActivate {
  constructor(
    @Inject(HumanAuthGuard) private readonly human: HumanAuthGuard,
    @Inject(ApiKeyGuard) private readonly machine: ApiKeyGuard,
    @Inject(ThrottlerGuard) private readonly throttler: ThrottlerGuard,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AgentNodesRequest>();
    if (request.headers['x-api-key'] === undefined)
      return this.human.canActivate(context);
    return (
      (await this.throttler.canActivate(context)) &&
      this.machine.canActivate(context)
    );
  }
}
