import { z } from 'zod';
import { uuid } from '../../common/uuid.schema.js';
import { parseInstanceId } from '../agents/agent-lease.service.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StandardSchemaValidationPipe,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { UserRole } from '../identity/entities/user.entity.js';
import {
  HumanAuthGuard,
  Roles,
  type HumanRequest,
} from '../identity/guards/human-auth.guard.js';
import { FlServerGuard } from './fl-server.guard.js';
import { flConfigPatchSchema, type FlConfigPatch } from './fl-config.js';
import {
  CreateFlServerDto,
  FlConnectionPatchDto,
  FlConfigAuditPageDto,
  FlConfigDto,
  FlConfigPatchDto,
  FlHeartbeatDto,
  FlRoundHistoryPageDto,
  FlServerSummaryDto,
  FlServerDetailDto,
  RegisteredFlServerDto,
  SetFlAgentAccessDto,
  VerifiedFlAgentDto,
  VerifyFlAgentDto,
  createFlServerSchema,
  flHeartbeatSchema,
  flHistoryQuerySchema,
  setFlAgentAccessSchema,
  verifyFlAgentSchema,
} from './fl.dto.js';
import { FlService, flConfigEtag } from './fl.service.js';

const flGrantSchema = z.strictObject({ agentId: uuid });
const serverIdParam = {
  name: 'serverId',
  schema: { type: 'string', format: 'uuid' },
};
const cursorQuery = {
  name: 'before',
  required: false,
  description: 'Cursor from the previous page.',
};
const etagHeaders = {
  ETag: {
    description: 'Current configuration validator.',
    schema: { type: 'string' },
  },
};
const parseUuid = new ParseUUIDPipe({ version: '4' });

@Controller('fl')
@UseGuards(HumanAuthGuard)
export class FlStatusController {
  constructor(@Inject(FlService) private readonly service: FlService) {}

  @Get('status')
  @Header('Cache-Control', 'no-store')
  status() {
    return this.service.activeSchemas();
  }
}

@ApiTags('FL server administration')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'A human access token is required.' })
@ApiForbiddenResponse({ description: 'Administrator role required.' })
@Controller('admin/fl-servers')
@UseGuards(HumanAuthGuard)
@UsePipes(StandardSchemaValidationPipe)
@Roles(UserRole.ADMIN)
export class AdminFlServerController {
  constructor(@Inject(FlService) private readonly service: FlService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: [FlServerSummaryDto] })
  list() {
    return this.service.listServers();
  }

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @ApiBody({ type: CreateFlServerDto })
  @ApiCreatedResponse({ type: RegisteredFlServerDto })
  @ApiBadRequestResponse({ description: 'Invalid server name.' })
  create(
    @Body({ schema: createFlServerSchema })
    { name, admissionMode }: CreateFlServerDto,
    @Req() request: HumanRequest,
  ) {
    return this.service.registerServer(name, request.user, admissionMode);
  }

  @Get(':serverId')
  @Header('Cache-Control', 'no-store')
  @ApiParam(serverIdParam)
  @ApiOkResponse({ type: FlServerDetailDto })
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  details(@Param('serverId', parseUuid) serverId: string) {
    return this.service.getDetails(serverId);
  }

  @Patch(':serverId/connection')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @ApiParam(serverIdParam)
  @ApiBody({ type: FlConnectionPatchDto })
  @ApiOkResponse({ type: FlServerDetailDto })
  @ApiBadRequestResponse({
    description: 'Invalid FL server connection settings.',
  })
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  updateConnection(
    @Param('serverId', parseUuid) serverId: string,
    @Body(
      new ValidationPipe({
        expectedType: FlConnectionPatchDto,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    )
    patch: FlConnectionPatchDto,
    @Req() request: HumanRequest,
  ) {
    return this.service.updateConnection(serverId, patch, request.user);
  }

  @Delete(':serverId')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam(serverIdParam)
  @ApiNoContentResponse({ description: 'FL server deleted.' })
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  @ApiResponse({ status: 409, description: 'The FL server is still online.' })
  remove(
    @Param('serverId', parseUuid) serverId: string,
    @Req() request: HumanRequest,
  ) {
    return this.service.remove(serverId, request.user);
  }

  @Post(':serverId/rotate-key')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiParam(serverIdParam)
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  rotateKey(
    @Param('serverId', parseUuid) serverId: string,
    @Req() request: HumanRequest,
  ) {
    return this.service.rotateKey(serverId, request.user);
  }

  @Get(':serverId/config')
  @Header('Cache-Control', 'no-store')
  @ApiParam(serverIdParam)
  @ApiOkResponse({ type: FlConfigDto, headers: etagHeaders })
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  async getConfig(
    @Param('serverId', parseUuid) serverId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const config = await this.service.getConfig(serverId);
    response.set('ETag', flConfigEtag(serverId, config.configVersion));
    return config;
  }

  @Patch(':serverId/config')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @ApiParam(serverIdParam)
  @ApiHeader({
    name: 'If-Match',
    required: true,
    description: 'Strong ETag from the current configuration.',
  })
  @ApiBody({ type: FlConfigPatchDto })
  @ApiOkResponse({ type: FlConfigDto, headers: etagHeaders })
  @ApiBadRequestResponse({
    description: 'Invalid configuration or missing quality-gate thresholds.',
  })
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  @ApiResponse({
    status: 412,
    description: 'The configuration ETag does not match.',
  })
  @ApiResponse({ status: 428, description: 'If-Match is required.' })
  async updateConfig(
    @Param('serverId', parseUuid) serverId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body({ schema: flConfigPatchSchema })
    patch: FlConfigPatch,
    @Req() request: HumanRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const config = await this.service.updateConfig(
      serverId,
      ifMatch,
      patch,
      request.user,
    );
    response.set('ETag', flConfigEtag(serverId, config.configVersion));
    return config;
  }

  @Get(':serverId/grants')
  @Header('Cache-Control', 'no-store')
  grants(@Param('serverId', parseUuid) serverId: string) {
    return this.service.listGrants(serverId);
  }

  @Post(':serverId/grants')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  grant(
    @Param('serverId', parseUuid) serverId: string,
    @Body({ schema: flGrantSchema }) body: { agentId: string },
    @Req() request: HumanRequest,
  ) {
    return this.service.updateGrant(serverId, body.agentId, true, request.user);
  }

  @Delete(':serverId/grants/:agentId')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  revoke(
    @Param('serverId', parseUuid) serverId: string,
    @Param('agentId', parseUuid) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.service.updateGrant(serverId, agentId, false, request.user);
  }

  @Get(':serverId/history')
  @Header('Cache-Control', 'no-store')
  @ApiParam(serverIdParam)
  @ApiQuery(cursorQuery)
  @ApiOkResponse({ type: FlRoundHistoryPageDto })
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  @ApiBadRequestResponse({ description: 'Invalid history cursor.' })
  history(
    @Param('serverId', parseUuid) serverId: string,
    @Query({ schema: flHistoryQuerySchema })
    { before }: { before?: string },
  ) {
    return this.service.roundHistory(serverId, before);
  }

  @Get(':serverId/audit-logs')
  @Header('Cache-Control', 'no-store')
  @ApiParam(serverIdParam)
  @ApiQuery(cursorQuery)
  @ApiOkResponse({ type: FlConfigAuditPageDto })
  @ApiNotFoundResponse({ description: 'FL server not found.' })
  @ApiBadRequestResponse({ description: 'Invalid audit cursor.' })
  auditLogs(
    @Param('serverId', parseUuid) serverId: string,
    @Query({ schema: flHistoryQuerySchema })
    { before }: { before?: string },
  ) {
    return this.service.auditLogs(serverId, before);
  }
}

@ApiTags('Internal FL server API')
@ApiBearerAuth('fl-server')
@ApiParam(serverIdParam)
@ApiUnauthorizedResponse({
  description: 'A credential for this FL server is required.',
})
@Controller('internal/fl/servers/:serverId')
@UseGuards(FlServerGuard)
@UsePipes(StandardSchemaValidationPipe)
export class InternalFlServerController {
  constructor(@Inject(FlService) private readonly service: FlService) {}

  @Get('config')
  @ApiHeader({
    name: 'If-None-Match',
    required: false,
    description: 'Last configuration ETag received.',
  })
  @ApiOkResponse({ type: FlConfigDto, headers: etagHeaders })
  @ApiResponse({
    status: 304,
    description: 'The configuration is unchanged.',
    headers: etagHeaders,
  })
  async getConfig(
    @Param('serverId') serverId: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() response: Response,
  ) {
    const config = await this.service.getConfig(serverId);
    const etag = flConfigEtag(serverId, config.configVersion);
    response.set({ ETag: etag, 'Cache-Control': 'no-store' });
    const unchanged = ifNoneMatch?.split(',').some((tag) => {
      const validator = tag.trim();
      return (
        validator === '*' || validator === etag || validator === `W/${etag}`
      );
    });
    if (unchanged) {
      response.status(HttpStatus.NOT_MODIFIED).end();
      return;
    }
    response.status(HttpStatus.OK).json(config);
  }

  @Post('heartbeat')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBody({ type: FlHeartbeatDto })
  @ApiNoContentResponse({ description: 'Heartbeat accepted.' })
  @ApiBadRequestResponse({
    description:
      'Invalid heartbeat or an unapplied future configuration version.',
  })
  heartbeat(
    @Param('serverId') serverId: string,
    @Body({ schema: flHeartbeatSchema })
    body: FlHeartbeatDto,
  ) {
    return this.service.heartbeat(serverId, body);
  }

  @Post('agents/verify')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiBody({ type: VerifyFlAgentDto })
  @ApiOkResponse({ type: VerifiedFlAgentDto })
  @ApiUnauthorizedResponse({
    description:
      'Invalid FL server credential or invalid, paused, or revoked agent key.',
  })
  @ApiForbiddenResponse({
    description: 'The authenticated agent lacks FL training access.',
  })
  @ApiBadRequestResponse({
    description: 'The request must contain an API key string.',
  })
  verify(
    @Param('serverId') serverId: string,
    @Headers('x-instance-id') instanceId: unknown,
    @Body({ schema: verifyFlAgentSchema })
    { apiKey }: VerifyFlAgentDto,
  ) {
    return this.service.verifyAgent(serverId, apiKey, parseInstanceId(instanceId));
  }
}

@ApiTags('FL server administration')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'A human access token is required.' })
@ApiForbiddenResponse({ description: 'Administrator role required.' })
@Controller('admin/fl-agents')
@UseGuards(HumanAuthGuard)
@UsePipes(StandardSchemaValidationPipe)
@Roles(UserRole.ADMIN)
export class AdminFlAgentAccessController {
  constructor(@Inject(FlService) private readonly service: FlService) {}

  @Put(':agentId/access')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam({ name: 'agentId', schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ type: SetFlAgentAccessDto })
  @ApiNoContentResponse({ description: 'Agent FL access updated.' })
  @ApiNotFoundResponse({ description: 'Agent not found.' })
  setAccess(
    @Param('agentId', parseUuid) agentId: string,
    @Body({ schema: setFlAgentAccessSchema })
    { enabled }: SetFlAgentAccessDto,
    @Req() request: HumanRequest,
  ) {
    return this.service.setAgentAccess(agentId, enabled, request.user);
  }
}
