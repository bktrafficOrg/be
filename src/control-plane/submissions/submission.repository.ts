import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model } from 'mongoose';
import { NodeSubmissionEntity } from './entities/node-submission.entity.js';

@Injectable()
export class SubmissionRepository {
  constructor(
    @InjectModel(NodeSubmissionEntity.name)
    private readonly submissions: Model<NodeSubmissionEntity>,
  ) {}

  async appendSubmissions(
    records: NodeSubmissionEntity[],
    session: ClientSession,
  ) {
    const identities = records.map(
      ({ agentId, nodeId, timestamp, generatedAt }) => ({
        agentId,
        nodeId,
        timestamp,
        generatedAt,
      }),
    );
    // The transaction holds the agent write lock, serializing upserts for this agent.
    const result = await this.submissions.bulkWrite(
      records.map((record, index) => ({
        updateOne: {
          filter: { ...identities[index], speedRatio: { $gte: 0 } },
          update: { $setOnInsert: record },
          upsert: true,
        },
      })),
      { session },
    );
    const stored = await this.submissions
      .find(
        { $or: identities, speedRatio: { $gte: 0 } },
        '_id nodeId timestamp',
      )
      .session(session)
      .lean()
      .exec();
    const byBucket = new Map(
      stored.map((record) => [submissionBucketKey(record), record._id]),
    );
    return {
      submissionIds: records.map((record) => {
        const id = byBucket.get(submissionBucketKey(record));
        if (!id)
          throw new Error('Stored prediction is missing from its batch.');
        return id;
      }),
      duplicates: records.length - result.upsertedCount,
    };
  }
}

export function submissionBucketKey({
  nodeId,
  timestamp,
}: {
  nodeId: string;
  timestamp: Date;
}) {
  return `${nodeId}:${timestamp.getTime()}`;
}
