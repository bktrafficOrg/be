import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { applicationConfig } from '../../config/application.config.js';
import { ForecastService } from '../../forecast/forecast.service.js';
import { MongoRegistrationRepository } from '../../topology/storage/mongo-registration.repository.js';
import { AgentRepository } from '../agents/agent.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { ActorType } from '../audit/entities/audit-log.entity.js';
import type { SubmissionDto } from './dto/submission.dto.js';
import {
  SubmissionRepository,
  submissionBucketKey,
} from './submission.repository.js';

@Injectable()
export class SubmissionService {
  private readonly logger = new Logger(SubmissionService.name);

  constructor(
    @Inject(MongoRegistrationRepository)
    private readonly graph: MongoRegistrationRepository,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @Inject(SubmissionRepository)
    private readonly submissions: SubmissionRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ForecastService) private readonly forecast: ForecastService,
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  async submit(
    agentId: string,
    { submissions }: SubmissionDto,
    apiKeyHash?: string,
  ) {
    const receivedAt = new Date();
    const latestAllowed =
      receivedAt.getTime() + this.config.forecast.maxClockSkewSeconds * 1000;
    const firstRow = new Map<string, number>();
    const records = submissions.map(
      ({ timestamp: rawTimestamp, ...submission }, index) => {
        const row = index + 1;
        const { targetTimestamp: timestamp } =
          this.forecast.resolveTimeBucket(rawTimestamp);
        const { nodeId, generatedAt } = submission;
        const key = submissionBucketKey({ nodeId, timestamp });
        const previous = firstRow.get(key);
        if (previous !== undefined) {
          throw new BadRequestException({
            message: `Rows ${previous} and ${row} have the same nodeId and normalized timestamp.`,
            rows: [previous, row],
            nodeId,
            timestamp,
          });
        }
        firstRow.set(key, row);
        if (generatedAt.getTime() > latestAllowed) {
          throw new BadRequestException(
            `Row ${row}: generatedAt is too far in the future.`,
          );
        }
        const horizonMinutes =
          (timestamp.getTime() - generatedAt.getTime()) / 60_000;
        if (horizonMinutes <= 0 || generatedAt > rawTimestamp) {
          throw new BadRequestException(
            `Row ${row}: generatedAt must not follow the original timestamp and must precede the normalized timestamp.`,
          );
        }
        return {
          ...submission,
          _id: randomUUID(),
          agentId,
          rawTimestamp,
          timestamp,
          createdAt: receivedAt,
          horizonMinutes,
        };
      },
    );
    const nodeIds = [...new Set(records.map(({ nodeId }) => nodeId))];
    const usesLegacySpeed = records.some(
      (record) => 'predictedSpeed' in record,
    );
    const result = await this.graph.transact(async (session) => {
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
      const nodeSpeeds = usesLegacySpeed
        ? new Map(
            (await this.graph.forecastNodes(nodeIds, session)).map((node) => [
              node._id,
              node,
            ]),
          )
        : undefined;
      const withRatios = records.map((record, index) => {
        if (!('predictedSpeed' in record)) return record;
        const { predictedSpeed, ...fields } = record;
        const node = nodeSpeeds?.get(record.nodeId);
        if (
          !node?.freeFlowSpeed ||
          (node.freeFlowVersion ?? 1) !== record.freeFlowVersion
        ) {
          throw new BadRequestException(
            `Row ${index + 1}: predictedSpeed requires the current free-flow speed version.`,
          );
        }
        const speedRatio = predictedSpeed / node.freeFlowSpeed;
        if (speedRatio > 1.5) {
          throw new BadRequestException(
            `Row ${index + 1}: converted speedRatio must be at most 1.5.`,
          );
        }
        return { ...fields, speedRatio };
      });
      const result = await this.submissions.appendSubmissions(
        withRatios,
        session,
      );
      await this.audit.append(
        {
          actorId: agentId,
          actorType: ActorType.MACHINE,
          action: 'NODE_SUBMISSION_RECEIVED',
          metadata: { nodeIds, ...result },
        },
        session,
      );
      return result;
    });
    if (usesLegacySpeed)
      this.logger.warn(`Agent ${agentId} submitted deprecated predictedSpeed.`);
    return result;
  }
}
