import { randomBytes } from 'node:crypto';
import {
  applyDecorators,
  BadRequestException,
  type CanActivate,
  type ExecutionContext,
  type Type,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { MACHINE_API } from '../../rate-limit/rate-limit.metadata.js';
import { ApiRateLimitGuard } from '../../rate-limit/rate-limit.module.js';
import { AgentAuthService } from '../agent-auth.service.js';
import { AgentLeaseService, agentLeaseConflict, parseInstanceId } from '../agent-lease.service.js';

const AGENT_LEASE_MODE = Symbol('Agent lease mode');
export const AgentLeaseMode = (mode: 'renew' | 'release') => SetMetadata(AGENT_LEASE_MODE, mode);

export type MachineRequest = Request & {
  agentId: string;
  instanceId: string;
  leaseToken?: string;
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
    @Inject(ApiRateLimitGuard)
    private readonly rateLimit: Pick<ApiRateLimitGuard, 'checkMachine'>,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<MachineRequest>();
    const mode: unknown = Reflect.getMetadata(AGENT_LEASE_MODE, context.getHandler());
    const { instanceId, apiKeyHash, agentId, managedNodeIds } =
      await this.authenticate(request, mode === 'renew').catch(async (error: unknown) => {
        if (error instanceof BadRequestException || error instanceof UnauthorizedException) {
          await this.rateLimit.checkMachine(context);
        }
        throw error;
      });
    Object.assign(request, { apiKeyHash, agentId, instanceId, managedNodeIds });
    await this.rateLimit.checkMachine(context);
    if (mode === 'renew') {
      const lease = await this.leases.acquireOrRotate(agentId, instanceId, randomBytes(24).toString('hex'));
      if (!lease.granted) {
        context.switchToHttp().getResponse<Response>().set('Retry-After', String(lease.remainingTtl));
        throw agentLeaseConflict();
      }
      // A lifecycle change could commit while Redis was granting this lease.
      try {
        await this.auth.requireCurrentKey(agentId, apiKeyHash);
      } catch (error) {
        await this.leases.release(agentId, lease.token);
        throw error;
      }
      request.leaseToken = lease.token;
    } else if (mode !== 'release' && !(await this.leases.verifyOwner(agentId, instanceId))) {
      throw agentLeaseConflict();
    }
    if (mode !== 'release') {
      await this.auth.reportSchemaVersion(agentId, apiKeyHash, request.headers['x-schema-version']);
    }
    return true;
  }

  private async authenticate(request: MachineRequest, renew: boolean) {
    const instanceId = parseInstanceId(request.headers['x-instance-id'], renew);
    const credentials = await this.auth.authenticate(request.headers['x-api-key']);
    return { ...credentials, instanceId };
  }
}
