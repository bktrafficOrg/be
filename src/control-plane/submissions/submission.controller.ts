import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
  StandardSchemaValidationPipe,
  UsePipes,
} from '@nestjs/common';
import { SubmissionService } from './submission.service.js';
import {
  observationBatchSchema,
  type ObservationBatch,
} from './dto/observation.dto.js';
import { ObservationService } from './observation.service.js';
import {
  MachineApi,
  type MachineRequest,
} from '../agents/guards/api-key.guard.js';
import {
  NodeAccessGuard,
  type SubmissionRequest,
} from './guards/node-access.guard.js';

@Controller()
export class SubmissionController {
  constructor(
    @Inject(SubmissionService) private readonly submissions: SubmissionService,
    @Inject(ObservationService)
    private readonly observations: ObservationService,
  ) {}

  @Post('nodes/observations')
  @MachineApi()
  @HttpCode(204)
  @UsePipes(StandardSchemaValidationPipe)
  observe(
    @Req() request: MachineRequest,
    @Body({ schema: observationBatchSchema }) body: ObservationBatch,
  ) {
    return this.observations.submit(request, body);
  }

  @Post([
    'nodes/submissions',
    'nodes/:nodeId/submissions',
    'topology/nodes/:nodeId/submissions',
  ])
  @MachineApi(NodeAccessGuard)
  submit(@Req() request: SubmissionRequest) {
    return this.submissions.submit(
      request.agentId,
      request.predictionBatch,
      request.apiKeyHash,
    );
  }
}
