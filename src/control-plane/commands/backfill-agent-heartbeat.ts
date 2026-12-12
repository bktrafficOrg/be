import { NestFactory } from '@nestjs/core';
import { postgresFor } from '../../storage/postgres-storage.js';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import type { Connection, Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import { uuid } from '../../common/uuid.schema.js';
import { AgentEntity } from '../agents/entities/agent.entity.js';

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const agents = app.get<Model<AgentEntity>>(getModelToken(AgentEntity.name));
  const connection = app.get<Connection>(getConnectionToken());
  const latest = await postgresFor(connection).query<{
    agentId: string; nodeId: string; receivedAt: Date;
  }>(`
    SELECT DISTINCT ON ("agentId", "nodeId")
      "agentId" AS "agentId", "nodeId" AS "nodeId",
      "createdAt" AS "receivedAt"
    FROM node_submissions WHERE "createdAt" IS NOT NULL
    ORDER BY "agentId", "nodeId", "createdAt" DESC
  `);

  let updated = 0;
  for (const { agentId, nodeId, receivedAt } of latest) {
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
