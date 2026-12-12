import { hydrate, RelationalPredicate } from './relational-model.js';

it('uses typed membership through the agent-node relation', () => {
  const predicate = new RelationalPredicate('agents');
  expect(
    predicate.where({
      managedNodes: { $all: ['a', 'b'] },
      'managedNodes.0': { $exists: true },
    }),
  ).toContain('agent_nodes');
  expect(predicate.values).toEqual([['a', 'b']]);
});

it('reconstitutes a date and bigint without silent precision loss', () => {
  const timestamp = new Date('2026-01-01T01:02:03.987Z');
  expect(
    hydrate('agents', {
      id: 'test',
      trainingTimestamp: timestamp,
      trainingRoundId: '9007199254740991',
    }),
  ).toEqual({
    _id: 'test',
    latestTrainingMetrics: { timestamp, roundId: Number.MAX_SAFE_INTEGER },
  });
  expect(() =>
    hydrate('users', { id: 'test', agentQuota: '9007199254740993' }),
  ).toThrow('exactly');
});
