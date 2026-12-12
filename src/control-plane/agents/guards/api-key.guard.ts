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
import type { Request } from 'express';
import { MACHINE_API } from '../../rate-limit/rate-limit.metadata.js';
import { AgentAuthService } from '../agent-auth.service.js';
import { AgentLeaseService, agentLeaseConflict, parseInstanceId } from '../agent-lease.service.js';

const AGENT_LEASE_MODE = Symbol('Agent lease mode');
export const AgentLeaseMode = (mode: 'renew' | 'release') => SetMetadata(AGENT_LEASE_MODE, mode);

export type MachineRequest = Request & {
  agentId: string;
  instanceId: string;
  managedNodeIds: string[];
  apiKeyHash: string;
};

export function MachineApi(...guards: Type<CanActivate>[]) {
  return applyDecorators(
    SetMetadata(MACHINE_API, true),
    UseGuards(ApiKeyGuard, ...guards),
  );
}

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    @Inject(AgentAuthService) private readonly auth: AgentAuthService,
    @Inject(AgentLeaseService) private readonly leases: AgentLeaseService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<MachineRequest>();
    const instanceId = parseInstanceId(request.headers['x-instance-id']);
    const { apiKeyHash, agentId, managedNodeIds } =
      await this.auth.authenticate(request.headers['x-api-key']);
    const mode: unknown = Reflect.getMetadata(AGENT_LEASE_MODE, context.getHandler());
    if (mode === 'renew') {
      if (!(await this.leases.acquireOrRenew(agentId, instanceId))) {
        throw agentLeaseConflict();
      }
      // A lifecycle change could commit while Redis was granting this lease.
      try {
        await this.auth.requireCurrentKey(agentId, apiKeyHash);
      } catch (error) {
        await this.leases.release(agentId, instanceId);
        throw error;
      }
    } else if (mode !== 'release' && !(await this.leases.verifyOwner(agentId, instanceId))) {
      throw agentLeaseConflict();
    }
    if (mode !== 'release') {
      await this.auth.reportSchemaVersion(agentId, apiKeyHash, request.headers['x-schema-version']);
    }
    Object.assign(request, { apiKeyHash, agentId, instanceId, managedNodeIds });
    return true;
  }
}
