import {
  Body,
  Controller,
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
  provisionAgentSchema,
  registerSchema,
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

  @Put(':agentId/status')
  @UsePipes(StandardSchemaValidationPipe)
  setEnabled(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: z.strictObject({ enabled: z.boolean() }) })
    body: { enabled: boolean },
    @Req() request: HumanRequest,
  ) {
    return this.agents.setEnabled(agentId, body.enabled, request.user);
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
    @Body({ schema: provisionAgentSchema }) payload: ProvisionAgentDto,
    @Req() request: HumanRequest,
  ) {
    return this.agents.provision(request.user, payload);
  }
}
