import {
  Controller,
  Header,
  Inject,
  Post,
  Param,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  Req,
  UseGuards,
} from '@nestjs/common';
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

  @Post(':agentId/rotate-key')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  rotateKey(
    @Param('agentId', new ParseUUIDPipe({ version: '4' })) agentId: string,
    @Req() request: HumanRequest,
  ) {
    return this.agents.rotateKey(agentId, request.user);
  }

  @Post()
  @Roles(UserRole.COLLABORATOR)
  @Header('Cache-Control', 'no-store')
  provision(@Req() request: HumanRequest) {
    return this.agents.provision(request.user);
  }
}
