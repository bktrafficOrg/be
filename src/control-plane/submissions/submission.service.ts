import { randomUUID } from 'node:crypto';
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { MongoRegistrationRepository } from '../../topology/storage/mongo-registration.repository.js';
import { AgentRepository } from '../agents/agent.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import type { SubmissionDto } from './dto/submission.dto.js';
import { SubmissionRepository } from './submission.repository.js';

@Injectable()
export class SubmissionService {
  constructor(
    @Inject(MongoRegistrationRepository)
    private readonly graph: MongoRegistrationRepository,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @Inject(SubmissionRepository)
    private readonly submissions: SubmissionRepository,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async submit(
    agentId: string,
    { submissions }: SubmissionDto,
    apiKeyHash?: string,
  ) {
    const receivedAt = new Date();
    const records = submissions.map((submission) => ({
      ...submission,
      _id: randomUUID(),
      agentId,
      createdAt: receivedAt,
    }));
    const nodeIds = [...new Set(records.map(({ nodeId }) => nodeId))];
    const submissionIds = records.map(({ _id }) => _id);
    await this.graph.transact(async (session) => {
      if (
        !(await this.agents.lockSubmissionAccess(
          agentId,
          nodeIds,
          session,
          apiKeyHash,
          receivedAt,
        ))
      ) {
        throw new ForbiddenException(
          'Agent is no longer allowed to submit to these nodes.',
        );
      }
      await this.submissions.appendSubmissions(records, session);
      await this.audit.append(
        {
          actorId: agentId,
          actorType: ActorType.MACHINE,
          action: 'NODE_SUBMISSION_RECEIVED',
          metadata: { nodeIds, submissionIds },
        },
        session,
      );
    });
    return { submissionIds };
  }
}
