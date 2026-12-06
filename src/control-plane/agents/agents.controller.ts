import {
  Body,
  Controller,
  Delete,
  Get,
  Put,
  Query,
  StandardSchemaValidationPipe,
  Header,
  Inject,
  Post,
  Param,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Req,
  UseGuards,
  UsePipes,
} from '@nestjs/common';
import {
  draftAgentSchema,
  draftNodeSchema,
  provisionAgentSchema,
  registerSchema,
  type DraftAgentDto,
  type DraftNodeDto,
  type ProvisionAgentDto,
  type RegisterDto,
} from '../../topology/dto/register.dto.js';
import { z } from 'zod';
import { validateDto } from '../../common/validate-dto.pipe.js';
import { AfterCursorDto } from '../../common/after-cursor.dto.js';
import { UserRole } from '../identity/entities/user.entity.js';
import {
  HumanAuthGuard,
  Roles,
  type HumanRequest,
} from '../identity/guards/human-auth.guard.js';
import { AgentService } from './agent.service.js';
import { uuid } from '../../common/uuid.schema.js';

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
  @Roles(UserRole.USER)
  @HttpCode(HttpStatus.NO_CONTENT)
  cancelDraft(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.cancelDraft(agentId, request.user);
  }

  @Get(':agentId/nodes')
  @Header('Cache-Control', 'no-store')
  getNodes(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.getTopology(agentId, request.user);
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
    return this.agents.changeDraftConnection(agentId, request.user, body);
  }

  @Delete(':agentId/connections')
  @Roles(UserRole.USER)
  @UsePipes(StandardSchemaValidationPipe)
  removeConnection(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: edgeSchema }) body: z.output<typeof edgeSchema>,
    @Req() request: HumanRequest,
  ) {
    return this.agents.changeDraftConnection(agentId, request.user, body, true);
  }

  @Post(':agentId/rotate-key')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  rotateKey(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.rotateKey(agentId, request.user);
  }

  @Post(':agentId/routes')
  @Roles(UserRole.USER)
  @UsePipes(StandardSchemaValidationPipe)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  registerPaths(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: registerSchema }) payload: RegisterDto,
    @Req() request: HumanRequest,
  ) {
    return this.agents.registerPaths(agentId, request.user, payload);
  }

  @Post()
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
