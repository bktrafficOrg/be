import { ConflictException } from '@nestjs/common';
import { AgentLeaseService } from '../control-plane/agents/agent-lease.service.js';
import { AuditService } from '../control-plane/audit/audit.service.js';
import { IdentityRepository } from '../control-plane/identity/identity.repository.js';
import { Test } from '@nestjs/testing';
import {
  applicationConfig,
  parseApplicationConfig,
} from '../config/application.config.js';
import { H3CoverageService } from './h3-coverage.service.js';
import {
  RegistrationRepository,
  type TopologyRegistrationPlan,
} from './storage/registration.repository.js';
import { TopologyPlanner } from './topology-planner.js';
import { TopologyService } from './topology.service.js';

const agentId = '4d923644-1710-4ec8-8330-b185ed92dfe8';

const route = [
  { lat: 10.771, lng: 106.657 },
  { lat: 10.772, lng: 106.658 },
];

async function setup(cellsByPath: string[][], threshold = '0.5') {
  const session = {};
  const repository = {
    mutateGraph: vi.fn(
      async (operation: (value: typeof session) => Promise<unknown>) =>
        operation(session),
    ),
    findCandidates: vi
      .fn<() => Promise<{ _id: string; h3Cells: string[] }[]>>()
      .mockResolvedValue([]),
    findActiveAgentForRegistration: vi
      .fn()
      .mockResolvedValue({ _id: agentId, managedNodes: [] }),
    saveRegistration: vi.fn(
      async (_id: string, plan: TopologyRegistrationPlan) => plan.nodeIds,
    ),
  };
  const h3Coverage = { getCellsByPath: vi.fn().mockResolvedValue(cellsByPath) };
  const module = await Test.createTestingModule({
    providers: [
      TopologyService,
      TopologyPlanner,
      { provide: AuditService, useValue: { append: vi.fn() } },
      { provide: IdentityRepository, useValue: {} },
      { provide: AgentLeaseService, useValue: { forceRelease: vi.fn() } },
      {
        provide: applicationConfig.KEY,
        useValue: parseApplicationConfig({
          TOPOLOGY_OVERLAP_THRESHOLD: threshold,
        }),
      },
      { provide: H3CoverageService, useValue: h3Coverage },
      { provide: RegistrationRepository, useValue: repository },
    ],
  }).compile();
  onTestFinished(() => module.close());
  return {
    service: module.get(TopologyService),
    repository,
    h3Coverage,
    session,
  };
}

describe('TopologyService registration', () => {
  it('rejects a second distinct node for an LSTM V1 agent before writing coverage', async () => {
    const { service, repository } = await setup([['a', 'b']]);
    repository.findActiveAgentForRegistration.mockResolvedValue({
      _id: agentId,
      managedNodes: ['existing-node'],
      modelId: 'lstm-v1',
    });
    await expect(service.register(agentId, { paths: [route] })).rejects.toThrow(
      'An LSTM V1 agent can manage only one node.',
    );
    expect(repository.saveRegistration).not.toHaveBeenCalled();
  });

  it('queries candidates once and persists one new and one reused node', async () => {
    const { service, repository, h3Coverage, session } = await setup([
      ['a', 'b', 'c', 'b'],
      ['d', 'e', 'd'],
    ]);
    repository.findCandidates.mockResolvedValue([
      { _id: 'less-overlap', h3Cells: ['a', 'out-of-route'] },
      { _id: 'best-overlap', h3Cells: ['a', 'a', 'b', 'out-of-route'] },
    ]);

    const result = await service.register(agentId, { paths: [route, route] });
    expect(result.agentId).toBe(agentId);
    expect(result.managedNodes).toEqual(['best-overlap', expect.any(String)]);
    expect(h3Coverage.getCellsByPath).toHaveBeenCalledWith([route, route]);
    expect(repository.findCandidates).toHaveBeenCalledExactlyOnceWith(
      ['a', 'b', 'c', 'd', 'e'],
      session,
    );
    expect(repository.saveRegistration).toHaveBeenCalledWith(
      agentId,
      {
        nodeIds: result.managedNodes,
        pathNodeIds: result.managedNodes,
        newNodes: [
          {
            _id: result.managedNodes[1],
            h3Cells: ['d', 'e', 'd'],
            coordinates: route.map(({ lat, lng }) => [lat, lng]),
          },
        ],
        extendedNodes: new Map([['best-overlap', new Set(['c'])]]),
      },
      session,
      { previousNodes: [] },
    );
  });

  it('extends the same node once per uncovered cell at the overlap threshold', async () => {
    const { service, repository, session } = await setup([
      ['a', 'b', 'c', 'c'],
      ['c', 'a', 'b', 'd'],
    ]);
    repository.findCandidates.mockResolvedValue([
      { _id: 'shared', h3Cells: ['a', 'b'] },
    ]);

    const result = await service.register(agentId, { paths: [route, route] });
    expect(result.managedNodes).toEqual(['shared']);
    expect(repository.saveRegistration).toHaveBeenCalledExactlyOnceWith(
      agentId,
      {
        nodeIds: ['shared'],
        pathNodeIds: ['shared', 'shared'],
        newNodes: [],
        extendedNodes: new Map([['shared', new Set(['c', 'd'])]]),
      },
      session,
      { previousNodes: [] },
    );
  });

  it('rejects a registration that adds no H3 coverage', async () => {
    const { service, repository } = await setup([
      ['a', 'b'],
      ['b', 'a'],
    ]);
    repository.findCandidates.mockResolvedValue([
      { _id: 'shared', h3Cells: ['a', 'b'] },
    ]);

    await expect(
      service.register(agentId, { paths: [route, route] }),
    ).rejects.toThrow(ConflictException);
    expect(repository.saveRegistration).not.toHaveBeenCalled();
  });

  it('counts distinct path and candidate cells and breaks equal matches by node ID', async () => {
    const { service, repository } = await setup(
      [
        ['a', 'b', 'b', 'b'],
        ['c', 'd', 'e'],
      ],
      '0.6',
    );
    repository.findCandidates.mockResolvedValue([
      { _id: 'z-match', h3Cells: ['a', 'a', 'b'] },
      { _id: 'a-match', h3Cells: ['a', 'b'] },
      { _id: 'below-threshold', h3Cells: ['c', 'c', 'c'] },
    ]);

    const result = await service.register(agentId, { paths: [route, route] });
    expect(result.managedNodes[0]).toBe('a-match');
    expect(result.managedNodes[1]).not.toBe('below-threshold');
  });
});
