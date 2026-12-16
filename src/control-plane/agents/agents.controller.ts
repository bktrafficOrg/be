import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Put,
  Patch,
  Query,
  StandardSchemaValidationPipe,
  Header,
  Headers,
  Res,
  Inject,
  Post,
  Param,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Req,
  UseGuards,
  UsePipes,
  ForbiddenException,
  SetMetadata,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  draftAgentSchema,
  draftNodeSchema,
  nodeNameSchema,
  pathSchema,
  provisionAgentSchema,
  registerAgentRoutesSchema,
  type DraftAgentDto,
  type DraftNodeDto,
  type ProvisionAgentDto,
  type RegisterAgentRoutesDto,
} from '../../topology/dto/register.dto.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { validateDto } from '../../common/validate-dto.pipe.js';
import { AfterCursorDto } from '../../common/after-cursor.dto.js';
import { UserRole } from '../identity/entities/user.entity.js';
import {
  HumanAuthGuard,
  Roles,
  type HumanRequest,
} from '../identity/guards/human-auth.guard.js';
import { AgentConfigDto } from './agent-config.dto.js';
import { CommandAckDto, CreateAgentCommandDto } from './agent-command.dto.js';
import { AgentService } from './agent.service.js';
import { uuid } from '../../common/uuid.schema.js';
import {
  type AgentNodesRequest,
  AgentNodesGuard,
} from './guards/agent-nodes.guard.js';
import { MACHINE_API } from '../rate-limit/rate-limit.metadata.js';

import { AgentLeaseMode, MachineApi, type MachineRequest } from './guards/api-key.guard.js';
import { AgentLeaseService } from './agent-lease.service.js';
import {
  localTrainingMetricsSchema,
  type LocalTrainingMetricsReport,
  trainingMetricsSchema,
  type TrainingMetricsReport,
} from './training-metrics.js';

const enabledSchema = z.strictObject({ enabled: z.boolean() });
const activateSchema = z.strictObject({
  status: z.literal('WAITING_FOR_DATA'),
});
const statusSchema = z.union([enabledSchema, activateSchema]);
const edgeSchema = z
  .strictObject({ source: uuid, target: uuid, twoWay: z.boolean().optional() })
  .refine(
    ({ source, target }) => source !== target,
    'A connection requires two distinct nodes.',
  );

const roadMetadataSchema = z
  .strictObject({
    freeFlowSpeed: z.number().positive().optional(),
    speedLimit: z.number().positive().optional(),
    roadClass: z.string().trim().min(1).max(100).optional(),
    lengthM: z.number().positive().optional(),
    path: pathSchema.optional(),
    nodeName: nodeNameSchema.optional(),
  })
  .refine(
    (metadata) => Object.keys(metadata).length > 0,
    'Provide at least one road field.',
  );

@Controller('agents')
@UseGuards(HumanAuthGuard)
export class AgentsController {
  constructor(@Inject(AgentService) private readonly agents: AgentService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @Query(validateDto(AfterCursorDto)) { after }: AfterCursorDto,
    @Req() request: HumanRequest,
  ) {
    return this.agents.list(request.user, after);
  }

  @Get('stats')
  @Header('Cache-Control', 'no-store')
  statistics(@Req() request: HumanRequest) {
    return this.agents.statistics(request.user);
  }

  @Get('health')
  @Roles(UserRole.USER)
  @Header('Cache-Control', 'no-store')
  healthOverview(@Req() request: HumanRequest) {
    return this.agents.healthOverview(request.user);
  }

  @Get(':agentId')
  @Header('Cache-Control', 'no-store')
  getSummary(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.getSummary(agentId, request.user);
  }

  @Get(':agentId/status')
  @Header('Cache-Control', 'no-store')
  getStatus(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.getStatus(agentId, request.user);
  }

  @Put(':agentId/status')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UsePipes(StandardSchemaValidationPipe)
  @Header('Cache-Control', 'no-store')
  setEnabled(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: statusSchema }) body: z.output<typeof statusSchema>,
    @Req() request: HumanRequest,
  ) {
    return 'status' in body
      ? this.agents.activateDraft(agentId, request.user)
      : this.agents.setEnabled(agentId, body.enabled, request.user);
  }

  @Delete(':agentId')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Roles(UserRole.USER)
  @HttpCode(HttpStatus.NO_CONTENT)
  cancelDraft(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.cancelDraft(agentId, request.user);
  }

  @Post(':agentId/commands')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  enqueueCommand(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body(validateDto(CreateAgentCommandDto)) body: CreateAgentCommandDto,
    @Req() request: HumanRequest,
  ) {
    return this.agents.enqueueCommand(agentId, body.command, request.user);
  }

  @Patch(':agentId/config')
  updateConfig(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body(validateDto(AgentConfigDto)) body: AgentConfigDto,
    @Req() request: HumanRequest,
  ) {
    const { localTraining, ...settings } = body;
    if (localTraining && Object.values(localTraining).every((value) => value === undefined))
      throw new BadRequestException('Provide at least one local training setting.');
    if (!localTraining && Object.values(settings).every((value) => value === undefined))
      throw new BadRequestException('Provide at least one agent setting.');
    return this.agents.updateConfig(agentId, body, request.user);
  }

  @Patch(':agentId/nodes/:nodeId')
  @UsePipes(StandardSchemaValidationPipe)
  updateRoadMetadata(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Param('nodeId', new ParseUUIDPipe({ version: '4' })) nodeId: string,
    @Body({ schema: roadMetadataSchema })
    metadata: z.output<typeof roadMetadataSchema>,
    @Req() request: HumanRequest,
  ) {
    return this.agents.updateRoadMetadata(
      agentId,
      nodeId,
      metadata,
      request.user,
    );
  }

  @Post(':agentId/nodes')
  @Roles(UserRole.USER)
  @UsePipes(StandardSchemaValidationPipe)
  addNode(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: draftNodeSchema }) body: DraftNodeDto,
    @Req() request: HumanRequest,
  ) {
    return this.agents.addDraftNode(agentId, request.user, body);
  }

  @Delete(':agentId/nodes/:nodeId')
  @Roles(UserRole.USER)
  @HttpCode(HttpStatus.NO_CONTENT)
  removeNode(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Param('nodeId', new ParseUUIDPipe({ version: '4' })) nodeId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.removeDraftNode(agentId, nodeId, request.user);
  }

  @Post(':agentId/connections')
  @Roles(UserRole.USER)
  @UsePipes(StandardSchemaValidationPipe)
  addConnection(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: edgeSchema }) body: z.output<typeof edgeSchema>,
    @Req() request: HumanRequest,
  ) {
    return this.agents.changeSetupConnection(agentId, request.user, body);
  }

  @Delete(':agentId/connections')
  @Roles(UserRole.USER)
  @UsePipes(StandardSchemaValidationPipe)
  removeConnection(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: edgeSchema }) body: z.output<typeof edgeSchema>,
    @Req() request: HumanRequest,
  ) {
    return this.agents.changeSetupConnection(agentId, request.user, body, true);
  }

  @Post(':agentId/rotate-key')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  rotateKey(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.rotateKey(agentId, request.user);
  }

  @Post(':agentId/routes')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Roles(UserRole.USER)
  @UsePipes(StandardSchemaValidationPipe)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  registerPaths(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: registerAgentRoutesSchema })
    payload: RegisterAgentRoutesDto,
    @Req() request: HumanRequest,
  ) {
    return this.agents.registerPaths(agentId, request.user, payload);
  }

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UsePipes(StandardSchemaValidationPipe)
  @Roles(UserRole.USER)
  @Header('Cache-Control', 'no-store')
  provision(
    @Body({ schema: z.union([draftAgentSchema, provisionAgentSchema]) })
    payload: DraftAgentDto | ProvisionAgentDto,
    @Req() request: HumanRequest,
  ) {
    return 'paths' in payload
      ? this.agents.provision(request.user, payload)
      : this.agents.createDraft(request.user, payload);
  }
}

@Controller('agents')
export class AgentNodesController {
  constructor(@Inject(AgentService) private readonly agents: AgentService) {}

  @Post(':agentId/commands/:commandId/ack')
  @MachineApi()
  @HttpCode(HttpStatus.NO_CONTENT)
  acknowledgeCommand(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Param('commandId', new ParseUUIDPipe({ version: '4' })) commandId: string,
    @Body(validateDto(CommandAckDto)) body: CommandAckDto,
    @Req() request: MachineRequest,
  ) {
    if (request.agentId !== agentId) throw new ForbiddenException();
    return this.agents.acknowledgeCommand(agentId, commandId, body.status);
  }

  @Post(':agentId/training-metrics')
  @MachineApi()
  @UsePipes(StandardSchemaValidationPipe)
  @HttpCode(HttpStatus.NO_CONTENT)
  reportTrainingMetrics(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: trainingMetricsSchema }) report: TrainingMetricsReport,
    @Req() request: MachineRequest,
  ) {
    if (request.agentId !== agentId) throw new ForbiddenException();
    return this.agents.reportTrainingMetrics(
      agentId,
      request.apiKeyHash,
      report,
    );
  }

  @Get(':agentId/nodes')
  @UseGuards(AgentNodesGuard)
  @SetMetadata(MACHINE_API, true)
  @Header('Cache-Control', 'no-store')
  getNodes(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: AgentNodesRequest,
  ) {
    if (request.headers['x-api-key'] !== undefined) {
      if (request.agentId !== agentId || !request.apiKeyHash)
        throw new ForbiddenException();
      return this.agents.getTopology(agentId, {
        apiKeyHash: request.apiKeyHash,
      });
    }
    return this.agents.getTopology(agentId, request.user);
  }
}

@Controller('api/agents/me')
export class AgentTopologyPullController {
  constructor(
    @Inject(AgentService) private readonly agents: AgentService,
    @Inject(AgentLeaseService) private readonly leases: AgentLeaseService,
  ) {}

  @Post('release')
  @MachineApi()
  @AgentLeaseMode('release')
  @HttpCode(HttpStatus.NO_CONTENT)
  async release(@Req() request: MachineRequest) {
    await this.leases.release(request.agentId, request.instanceId);
  }

  @Post('local-training-metrics')
  @MachineApi()
  @UsePipes(StandardSchemaValidationPipe)
  @HttpCode(HttpStatus.NO_CONTENT)
  reportLocalTrainingMetrics(
    @Body({ schema: localTrainingMetricsSchema }) report: LocalTrainingMetricsReport,
    @Req() request: MachineRequest,
  ) {
    return this.agents.reportLocalTrainingMetrics(
      request.agentId,
      request.apiKeyHash,
      report,
    );
  }

  @Get('metadata')
  @MachineApi()
  @AgentLeaseMode('renew')
  @Header('Cache-Control', 'no-store')
  metadata(@Req() request: MachineRequest, @Res({ passthrough: true }) response: Response) {
    response.set('X-Agent-Lease-Ttl-Seconds', String(this.leases.ttlSeconds));
    if (request.leaseToken) response.set('X-Lease-Token', request.leaseToken);
    return this.agents.pullMetadata(request.agentId, request.apiKeyHash);
  }

  @Get('topology')
  @MachineApi()
  async pull(
    @Req() request: MachineRequest,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() response: Response,
  ) {
    const { topology, flServerRevisions } = await this.agents.pullTopology(
      request.agentId,
      request.apiKeyHash,
    );
    const body = JSON.stringify(topology);
    const version = createHash('sha256')
      .update(body)
      .update(JSON.stringify(flServerRevisions))
      .digest('base64url');
    const etag = `"${version}"`;
    response.set({ ETag: etag, 'Cache-Control': 'private, no-cache' });
    response.vary('x-api-key');
    response.vary('x-instance-id');
    const unchanged = ifNoneMatch?.split(',').some((tag) => {
      const validator = tag.trim().replace(/^W\//, '');
      return validator === '*' || validator === etag;
    });
    if (unchanged) {
      response.status(HttpStatus.NOT_MODIFIED).end();
      return;
    }
    response.status(HttpStatus.OK).type('json').send(body);
  }
}
