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
    records: Omit<NodeSubmissionEntity, 'createdAt'>[],
    session: ClientSession,
  ) {
    await this.submissions.insertMany(records, { session });
  }
}
