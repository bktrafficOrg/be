import { Controller, Inject, Post, Req } from '@nestjs/common';
import { SubmissionService } from './submission.service.js';
import { MachineApi } from '../agents/guards/api-key.guard.js';
import {
  NodeAccessGuard,
  type SubmissionRequest,
} from './guards/node-access.guard.js';

@Controller()
export class SubmissionController {
  constructor(
    @Inject(SubmissionService) private readonly submissions: SubmissionService,
  ) {}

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
