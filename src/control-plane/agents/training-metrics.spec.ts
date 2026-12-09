import { describe, expect, it } from 'vitest';
import { localTrainingMetricsSchema } from './training-metrics.js';

const run = {
  baseModelVersion: 'fl-r2',
  trainedAt: '2026-12-10T03:00:00.000Z',
};
const completed = {
  ...run,
  status: 'completed',
  epochs: 5,
  samplesCount: 96,
  trainLoss: 0,
  mae: 2,
  rmse: 3,
};
const skipped = { ...run, status: 'skipped', epochs: 0, samplesCount: 0 };

describe('localTrainingMetricsSchema', () => {
  it.each([completed, { ...completed, valLoss: 0 }, skipped])(
    'accepts valid $status reports',
    (report) => expect(localTrainingMetricsSchema.parse(report)).toEqual(report),
  );

  it.each([
    { ...completed, status: 'failed' },
    { ...completed, epochs: 0 },
    { ...completed, samplesCount: 1.5 },
    { ...completed, trainLoss: undefined },
    { ...completed, valLoss: -1 },
    { ...completed, mae: NaN },
    { ...completed, rmse: Infinity },
    { ...completed, trainedAt: 'yesterday' },
    { ...completed, baseModelVersion: '' },
    { ...completed, agentId: 'another-agent' },
    { ...skipped, trainLoss: 0 },
    { ...skipped, samplesCount: 96 },
  ])('rejects invalid or inconsistent reports %#', (report) => {
    expect(localTrainingMetricsSchema.safeParse(report).success).toBe(false);
  });
});
