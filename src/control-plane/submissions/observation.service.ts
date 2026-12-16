import { lstmBucketMs, lstmModelId } from '../../common/traffic-model.js';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import { AgentRepository } from '../agents/agent.repository.js';
import type { MachineRequest } from '../agents/guards/api-key.guard.js';
import type { ObservationBatch } from './dto/observation.dto.js';
import { NodeObservationEntity } from './entities/node-observation.entity.js';

@Injectable()
export class ObservationService {
  constructor(
    @Inject(RegistrationRepository)
    private readonly graph: RegistrationRepository,
    @Inject(AgentRepository) private readonly agents: AgentRepository,
    @InjectModel(NodeObservationEntity.name)
    private readonly observations: Model<NodeObservationEntity>,
  ) {}

  async submit(
    { agentId, apiKeyHash }: MachineRequest,
    { observations }: ObservationBatch,
  ) {
    const receivedAt = new Date();
    if (observations.some(({ bucketStart }) => bucketStart > receivedAt)) {
      throw new BadRequestException(
        'Observation buckets must not start in the future.',
      );
    }
    const hasFiveMinuteBuckets = observations.some(({ bucketStart, validUntil }) =>
      validUntil.getTime() - bucketStart.getTime() === lstmBucketMs);
    if (hasFiveMinuteBuckets && observations.some(({ bucketStart, validUntil }) =>
      validUntil.getTime() - bucketStart.getTime() !== lstmBucketMs || validUntil > receivedAt)) {
      throw new BadRequestException('LSTM observations must be closed five-minute buckets.');
    }
    const nodeIds = [...new Set(observations.map(({ nodeId }) => nodeId))];
    await this.graph.transactIngestion(agentId, async (session) => {
      if (
        !(await this.agents.lockSubmissionAccess(
          agentId,
          nodeIds,
          session,
          apiKeyHash,
          receivedAt,
          'observation',
          ...(hasFiveMinuteBuckets ? [lstmModelId] as const : []),
        ))
      ) {
        throw new ForbiddenException(
          'Agent may not submit observations for these nodes.',
        );
      }
      await this.observations.bulkWrite(
        observations.map(({ nodeId, bucketStart, ...fields }) => ({
          updateOne: {
            filter: { agentId, nodeId, bucketStart, validUntil: fields.validUntil },
            update: { $set: fields },
            upsert: true,
          },
        })),
        { session },
      );
    });
  }
}
