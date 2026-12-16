import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { ClientSession, Model } from 'mongoose';
import type { RegistrationRepository } from '../../topology/storage/registration.repository.js';
import type { AgentRepository } from '../agents/agent.repository.js';
import type { MachineRequest } from '../agents/guards/api-key.guard.js';
import type { NodeObservationEntity } from './entities/node-observation.entity.js';
import { ObservationService } from './observation.service.js';

const { service, lock, bulkWrite, session } = fixtures();
const request = { agentId: 'agent', apiKeyHash: 'key' } as MachineRequest;
const observation = {
  nodeId: 'road',
  observedSpeed: 25,
  bucketStart: new Date(0),
  validUntil: new Date(900_000),
};

function fixtures() {
  const session = {} as ClientSession;
  const lock = vi.fn();
  const bulkWrite = vi.fn();
  const service = new ObservationService(
    {
      transactIngestion: (_agentId: string, operation: (session: ClientSession) => unknown) =>
        operation(session),
    } as RegistrationRepository,
    { lockSubmissionAccess: lock } as unknown as AgentRepository,
    { bulkWrite } as unknown as Model<NodeObservationEntity>,
  );
  return { service, lock, bulkWrite, session };
}

beforeEach(() => vi.clearAllMocks());

it('upserts using the agent, node, and bucket identity only after access is locked', async () => {
  lock.mockResolvedValue(true);
  await service.submit(request, { observations: [observation] });
  expect(lock).toHaveBeenCalledWith(
    'agent',
    ['road'],
    session,
    'key',
    expect.any(Date),
    'observation',
  );
  expect(bulkWrite).toHaveBeenCalledWith(
    [
      {
        updateOne: {
          filter: {
            agentId: 'agent',
            nodeId: 'road',
            bucketStart: observation.bucketStart,
            validUntil: observation.validUntil,
          },
          update: {
            $set: { observedSpeed: 25, validUntil: observation.validUntil },
          },
          upsert: true,
        },
      },
    ],
    { session },
  );
});

it('writes nothing when node ownership or node data sharing is denied', async () => {
  lock.mockResolvedValue(false);
  await expect(
    service.submit(request, { observations: [observation] }),
  ).rejects.toThrow(ForbiddenException);
  expect(bulkWrite).not.toHaveBeenCalled();
});

it('rejects a future bucket before locking access', async () => {
  const future = {
    ...observation,
    bucketStart: new Date(Date.now() + 900_000),
  };
  await expect(
    service.submit(request, { observations: [future] }),
  ).rejects.toThrow(BadRequestException);
  expect(lock).not.toHaveBeenCalled();
});

it('requires an LSTM agent for a closed five-minute observation', async () => {
  lock.mockResolvedValue(true);
  await service.submit(request, { observations: [{ ...observation, validUntil: new Date(300_000) }] });
  expect(lock).toHaveBeenCalledWith(
    'agent', ['road'], session, 'key', expect.any(Date), 'observation', 'lstm-v1',
  );
});
