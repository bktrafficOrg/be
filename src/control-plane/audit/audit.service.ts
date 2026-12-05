import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Model } from 'mongoose';
import { AuditLogEntity } from './entities/audit-log.entity.js';

type AuditEntry = Pick<
  AuditLogEntity,
  'actorId' | 'actorType' | 'action' | 'targetId'
> &
  Partial<Pick<AuditLogEntity, 'metadata'>>;

@Injectable()
export class AuditService {
  constructor(
    @InjectModel(AuditLogEntity.name)
    private readonly logs: Model<AuditLogEntity>,
  ) {}

  async append(entry: AuditEntry, session: ClientSession) {
    await new this.logs({ _id: randomUUID(), ...entry }).save({ session });
  }
}
