import { NestFactory } from '@nestjs/core';
import { z } from 'zod';
import { AppModule } from '../../app.module.js';
import { AgentService } from '../agents/agent.service.js';
import { uuid } from '../../common/uuid.schema.js';

const ids = z
  .object({
    adminId: uuid,
    ownerId: uuid,
    agentId: uuid,
  })
  .safeParse({
    adminId: process.env.BKTRAFFIC_ADMIN_ID,
    ownerId: process.env.BKTRAFFIC_OWNER_ID,
    agentId: process.env.BKTRAFFIC_AGENT_ID,
  });
if (!ids.success) {
  throw new Error(
    'Set BKTRAFFIC_ADMIN_ID, BKTRAFFIC_OWNER_ID, and BKTRAFFIC_AGENT_ID to UUIDs.',
  );
}

const app = await NestFactory.createApplicationContext(AppModule, {
  logger: ['error', 'warn'],
});
try {
  const { adminId, ownerId, agentId } = ids.data;
  const result = await app
    .get(AgentService)
    .enrollLegacyAgent(adminId, ownerId, agentId);
  console.log(JSON.stringify(result));
} finally {
  await app.close();
}
