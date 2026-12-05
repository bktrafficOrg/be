import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import { uuid } from '../../common/uuid.schema.js';
import { AgentEntity } from '../agents/entities/agent.entity.js';
import { NodeSubmissionEntity } from '../submissions/entities/node-submission.entity.js';

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const agents = app.get<Model<AgentEntity>>(getModelToken(AgentEntity.name));
  const submissions = app.get<Model<NodeSubmissionEntity>>(
    getModelToken(NodeSubmissionEntity.name),
  );
  const latest = submissions
    .aggregate<{
      _id: { agentId: string; nodeId: string };
      receivedAt: Date;
    }>([
      { $match: { createdAt: { $type: 'date' } } },
      {
        $group: {
          _id: { agentId: '$agentId', nodeId: '$nodeId' },
          receivedAt: { $max: '$createdAt' },
        },
      },
    ])
    .allowDiskUse(true)
    .cursor({ batchSize: 200 });

  let updated = 0;
  for await (const {
    _id: { agentId, nodeId },
    receivedAt,
  } of latest) {
    if (!uuid.safeParse(agentId).success || !uuid.safeParse(nodeId).success)
      continue;
    const result = await agents.updateOne(
      {
        _id: agentId,
        managedNodes: nodeId,
        monitoringSince: { $exists: false },
        [`nodeMonitoringSince.${nodeId}`]: { $exists: false },
      },
      { $max: { [`lastSubmissions.${nodeId}`]: receivedAt } },
      { timestamps: false },
    );
    updated += result.modifiedCount;
  }
  const empty = await agents.updateMany(
    { 'managedNodes.0': { $exists: false }, apiKeyHash: { $exists: true } },
    { $unset: { apiKeyHash: 1 } },
    { timestamps: false },
  );
  console.log(`Cleared ${empty.modifiedCount} legacy keys without routes.`);
  console.log(`Backfilled heartbeat for ${updated} agent/node assignments.`);
} finally {
  await app.close();
}
