import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  MachineApi,
  type MachineRequest,
} from '../control-plane/agents/guards/api-key.guard.js';
import {
  HumanAuthGuard,
  Roles,
  type HumanRequest,
} from '../control-plane/identity/guards/human-auth.guard.js';
import { z } from 'zod';
import { UserRole } from '../control-plane/identity/entities/user.entity.js';
import { uuid } from '../common/uuid.schema.js';
import { TomtomService } from '../tomtom/tomtom.service.js';
import { type RegisterDto, registerSchema } from './dto/register.dto.js';
import { TopologyService } from './topology.service.js';

const coordinateQuery = z
  .string()
  .trim()
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i)
  .transform(Number);

@Controller('topology')
export class TopologyController {
  constructor(
    @Inject(TopologyService) private readonly topologyService: TopologyService,
    @Inject(TomtomService) private readonly tomtomService: TomtomService,
  ) {}

  @Get('snap-to-road')
  @UseGuards(HumanAuthGuard)
  @Roles(UserRole.USER, UserRole.ADMIN)
  @UsePipes(StandardSchemaValidationPipe)
  async snapToRoad(
    @Query('lat', { schema: coordinateQuery.pipe(z.number().min(-90).max(90)) })
    lat: number,
    @Query('lng', {
      schema: coordinateQuery.pipe(z.number().min(-180).max(180)),
    })
    lng: number,
    @Query('details', { schema: z.literal('true').optional() })
    details: 'true' | undefined,
  ) {
    const segment = await this.tomtomService.snapToNearestRoad(lat, lng);
    return details ? segment : segment.path;
  }

  @Post('register')
  @UsePipes(StandardSchemaValidationPipe)
  @HttpCode(HttpStatus.OK)
  @MachineApi()
  registerTopology(
    @Body({ schema: registerSchema }) payload: RegisterDto,
    @Req() request: Pick<MachineRequest, 'agentId' | 'apiKeyHash'>,
  ) {
    return this.topologyService.register(
      request.agentId,
      payload,
      request.apiKeyHash,
    );
  }

  @Get('agents/:agentId')
  @UseGuards(HumanAuthGuard)
  getAgent(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.topologyService.getAgent(agentId, request.user);
  }

  @Put('agents/:agentId/nodes')
  @UseGuards(HumanAuthGuard)
  @UsePipes(StandardSchemaValidationPipe)
  replaceNodes(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Body({ schema: z.strictObject({ nodeIds: z.array(uuid).max(1000) }) })
    body: { nodeIds: string[] },
    @Req() request: HumanRequest,
  ) {
    return this.topologyService.updateNodes(agentId, request.user, {
      replace: body.nodeIds,
    });
  }

  @Put('agents/:agentId/nodes/:nodeId')
  @UseGuards(HumanAuthGuard)
  @Roles(UserRole.ADMIN)
  assignNode(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Param('nodeId', new ParseUUIDPipe({ version: '4' })) nodeId: string,
    @Req() request: HumanRequest,
  ) {
    return this.topologyService.updateNodes(agentId, request.user, {
      add: nodeId,
    });
  }

  @Delete('agents/:agentId/nodes/:nodeId')
  @UseGuards(HumanAuthGuard)
  removeNode(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Param('nodeId', new ParseUUIDPipe({ version: '4' })) nodeId: string,
    @Req() request: HumanRequest,
  ) {
    return this.topologyService.updateNodes(agentId, request.user, {
      remove: nodeId,
    });
  }

  @Post('agents/:agentId/nodes/:nodeId/transfer')
  @HttpCode(HttpStatus.OK)
  @UseGuards(HumanAuthGuard)
  @Roles(UserRole.ADMIN)
  @UsePipes(StandardSchemaValidationPipe)
  transferNode(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Param('nodeId', new ParseUUIDPipe({ version: '4' })) nodeId: string,
    @Body({ schema: z.strictObject({ toAgentId: uuid }) })
    body: { toAgentId: string },
    @Req() request: HumanRequest,
  ) {
    return this.topologyService.updateNodes(agentId, request.user, {
      transfer: nodeId,
      toAgentId: body.toAgentId,
    });
  }

  @Delete('agents/:agentId')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(HumanAuthGuard)
  unregister(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.topologyService.unregister(agentId, request.user);
  }
}
