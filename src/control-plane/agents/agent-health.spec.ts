import { agentHealth } from './agent-health.js';
import { AgentStatus, type AgentEntity } from './entities/agent.entity.js';

const timeout = 300_000;
const start = 400_000;
const agent = {
  _id: 'agent-id',
  status: AgentStatus.ONLINE,
  managedNodes: ['node-id'],
  monitoringSince: new Date(start),
} satisfies AgentEntity;

it('includes the timeout boundary and expires one millisecond later', () => {
  const connected = {
    ...agent,
    lastSubmissions: { 'node-id': new Date(start) },
  };
  expect(agentHealth(connected, start + timeout, timeout).status).toBe(
    'HEALTHY',
  );
  expect(agentHealth(connected, start + timeout + 1, timeout).status).toBe(
    'DISCONNECTED',
  );
});

it('requires fresh submissions after resuming and keeps paused agents inactive', () => {
  const lastSubmissions = { 'node-id': new Date(start - 1) };
  expect(
    agentHealth({ ...agent, lastSubmissions }, start, timeout).status,
  ).toBe('WAITING');
  expect(
    agentHealth(
      { ...agent, lastSubmissions, status: AgentStatus.PAUSED },
      start,
      timeout,
    ).status,
  ).toBe('INACTIVE');
});

it('expires the Control Plane signal independently of prediction health', () => {
  const seen = { ...agent, lastSeenAt: new Date(start + timeout) };
  expect(agentHealth(seen, start + timeout * 2, timeout)).toMatchObject({
    signalStatus: 'CONNECTED',
    status: 'DISCONNECTED',
    nodes: [{ status: 'NO_SIGNAL' }],
    lastSubmissionAt: null,
  });
  expect(agentHealth(seen, start + timeout * 2 + 1, timeout).signalStatus).toBe(
    'DISCONNECTED',
  );
  expect(
    agentHealth(
      { ...seen, monitoringSince: new Date(start + timeout + 1) },
      start + timeout + 1,
      timeout,
    ).signalStatus,
  ).toBe('WAITING');
  expect(
    agentHealth({ ...seen, status: AgentStatus.PAUSED }, start + timeout, timeout)
      .signalStatus,
  ).toBe('INACTIVE');
});

it('gives a newly assigned node one interval without borrowing another node’s signal', () => {
  const now = start + timeout + 1;
  const extended = {
    ...agent,
    managedNodes: ['node-id', 'new-node-id'],
    nodeMonitoringSince: { 'new-node-id': new Date(now) },
    lastSubmissions: { 'node-id': new Date(now) },
  };
  const health = agentHealth(extended, now, timeout);
  expect(health.status).toBe('WAITING');
  expect(health.nodes.map(({ status }) => status)).toEqual([
    'HEALTHY',
    'WAITING',
  ]);
});
