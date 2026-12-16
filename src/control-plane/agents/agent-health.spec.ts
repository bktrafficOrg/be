import { parseApplicationConfig } from '../../config/application.config.js';
import { agentHealth } from './agent-health.js';
import { AgentStatus, type AgentEntity } from './entities/agent.entity.js';

const timeout = 300_000;
const timeouts = {
  signalTimeoutMs: timeout,
  nodeSubmissionTimeoutMs: parseApplicationConfig({}).nodeSubmissionTimeoutMs,
};
const start = 400_000;
const agent = {
  _id: 'agent-id',
  status: AgentStatus.ONLINE,
  managedNodes: ['node-id'],
  monitoringSince: new Date(start),
} satisfies AgentEntity;

it('keeps a node healthy for 22 minutes and 30 seconds after a prediction', () => {
  const connected = {
    ...agent,
    lastSubmissions: { 'node-id': new Date(start) },
  };
  const nodeTimeout = 1_350_000;
  expect(agentHealth(connected, start + nodeTimeout, timeouts)).toMatchObject({
    status: 'HEALTHY',
    nodes: [{ status: 'HEALTHY' }],
  });
  expect(
    agentHealth(connected, start + nodeTimeout + 1, timeouts),
  ).toMatchObject({
    status: 'DISCONNECTED',
    nodes: [{ status: 'NO_SIGNAL' }],
  });
  expect(agentHealth(agent, start + nodeTimeout, timeouts).nodes[0].status).toBe(
    'WAITING',
  );
  expect(
    agentHealth(agent, start + nodeTimeout + 1, timeouts).nodes[0].status,
  ).toBe('NO_SIGNAL');
});

it('requires fresh submissions after resuming and keeps paused agents inactive', () => {
  const lastSubmissions = { 'node-id': new Date(start - 1) };
  expect(
    agentHealth({ ...agent, lastSubmissions }, start, timeouts).status,
  ).toBe('WAITING');
  expect(
    agentHealth(
      { ...agent, lastSubmissions, status: AgentStatus.PAUSED },
      start,
      timeouts,
    ).status,
  ).toBe('INACTIVE');
});

it('expires the Control Plane signal independently of prediction health', () => {
  const seen = { ...agent, lastSeenAt: new Date(start + timeout) };
  expect(agentHealth(seen, start + timeout * 2, timeouts)).toMatchObject({
    signalStatus: 'CONNECTED',
    status: 'WAITING',
    nodes: [{ status: 'WAITING' }],
    lastSubmissionAt: null,
  });
  expect(agentHealth(seen, start + timeout * 2 + 1, timeouts).signalStatus).toBe(
    'DISCONNECTED',
  );
  expect(
    agentHealth(
      { ...seen, monitoringSince: new Date(start + timeout + 1) },
      start + timeout + 1,
      timeouts,
    ).signalStatus,
  ).toBe('WAITING');
  expect(
    agentHealth(
      { ...seen, status: AgentStatus.PAUSED },
      start + timeout,
      timeouts,
    ).signalStatus,
  ).toBe('INACTIVE');
});

it('gives a newly assigned node a grace period without borrowing another node’s signal', () => {
  const now = start + timeout + 1;
  const extended = {
    ...agent,
    managedNodes: ['node-id', 'new-node-id'],
    nodeMonitoringSince: { 'new-node-id': new Date(now) },
    lastSubmissions: { 'node-id': new Date(now) },
  };
  const health = agentHealth(extended, now, timeouts);
  expect(health.status).toBe('WAITING');
  expect(health.nodes.map(({ status }) => status)).toEqual([
    'HEALTHY',
    'WAITING',
  ]);
});

it('uses a five-minute cadence for V1 without tying forecast freshness to the connection', () => {
  const now = start + 450_001;
  const result = agentHealth({
    ...agent,
    modelId: 'lstm-v1',
    lastSeenAt: new Date(now),
    lastSubmissions: { 'node-id': new Date(start) },
  }, now, timeouts);
  expect(result).toMatchObject({
    signalStatus: 'CONNECTED',
    forecastTimeoutMs: 450_000,
    nodes: [{ status: 'NO_SIGNAL' }],
  });
});

it('reports forecasts as unshared for both public and private agents', () => {
  const now = start + timeouts.nodeSubmissionTimeoutMs + 1;
  for (const flMode of ['PUBLIC', 'PRIVATE'] as const) {
    expect(agentHealth({
      ...agent, flMode, shareNodeData: false, lastSeenAt: new Date(now),
    }, now, timeouts)).toMatchObject({
      signalStatus: 'CONNECTED',
      status: 'NOT_SHARED',
      shareNodeData: false,
      nodes: [{ status: 'NOT_SHARED' }],
    });
  }
});
