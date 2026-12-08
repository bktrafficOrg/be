import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { AgentAuthService } from './agent-auth.service.js';
import type { AgentRepository } from './agent.repository.js';
import { generateApiKey, hashApiKey } from './api-key.js';

it('records schema versions only for authenticated agent requests with a valid header', async () => {
  const agentId = randomUUID();
  const key = generateApiKey(agentId);
  const apiKeyHash = hashApiKey(key);
  const reportSchemaVersion = vi.fn();
  const agents = {
    findCredentials: vi.fn().mockResolvedValue({
      _id: agentId,
      ownerId: randomUUID(),
      apiKeyHash,
      managedNodes: [randomUUID()],
    }),
    reportSchemaVersion,
  } as unknown as AgentRepository;
  const auth = new AgentAuthService(agents);

  await expect(
    auth.authenticate(generateApiKey(agentId), 'v2'),
  ).rejects.toThrow(UnauthorizedException);
  await auth.authenticate(key);
  await auth.authenticate(key, 'v1, v2');
  expect(reportSchemaVersion).not.toHaveBeenCalled();

  await auth.authenticate(key, 'v2');
  expect(reportSchemaVersion).toHaveBeenCalledExactlyOnceWith(
    agentId,
    apiKeyHash,
    'v2',
  );
});
