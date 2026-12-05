import {
  BadRequestException,
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { MachineRequest } from '../../agents/guards/api-key.guard.js';
import {
  nodeParamsSchema,
  submissionSchema,
  type SubmissionDto,
} from '../dto/submission.dto.js';

export type SubmissionRequest = MachineRequest & {
  predictionBatch: SubmissionDto;
};

@Injectable()
export class NodeAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<SubmissionRequest>();
    const managedNodes = new Set(request.managedNodeIds);

    if (request.params.nodeId !== undefined) {
      const params = nodeParamsSchema.safeParse(request.params);
      if (!params.success) throw new BadRequestException('Invalid node ID.');
      if (!managedNodes.has(params.data.nodeId)) {
        throw new ForbiddenException('Agent does not manage this node.');
      }
    }

    const batch = submissionSchema.safeParse(request.body);
    if (!batch.success) {
      throw new BadRequestException({
        message: 'Invalid prediction batch.',
        issues: batch.error.issues,
      });
    }
    if (
      batch.data.submissions.some(({ nodeId }) => !managedNodes.has(nodeId))
    ) {
      throw new ForbiddenException(
        'Agent does not manage every node in the batch.',
      );
    }
    if (
      request.params.nodeId !== undefined &&
      batch.data.submissions.some(
        ({ nodeId }) => nodeId !== request.params.nodeId,
      )
    ) {
      throw new BadRequestException(
        'Every submission must match the node ID in the URL.',
      );
    }

    request.predictionBatch = batch.data;
    return true;
  }
}
