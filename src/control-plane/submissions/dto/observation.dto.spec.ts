import { observationBatchSchema } from './observation.dto.js';

const observation = {
  nodeId: 'a5595861-56f1-4576-9589-fddbdfaca552',
  observedSpeed: 0,
  bucketStart: '2026-12-10T10:00:00+07:00',
  validUntil: '2026-12-10T03:15:00Z',
};

describe('observation batch', () => {
  it('accepts zero speed and normalizes UTC timestamps', () => {
    const { observations } = observationBatchSchema.parse({
      observations: [observation],
    });
    expect(observations[0].bucketStart).toEqual(
      new Date('2026-12-10T03:00:00Z'),
    );
  });

  it.each([
    { observedSpeed: -1 },
    { observedSpeed: Infinity },
    { observedSpeed: '0' },
    { bucketStart: '2026-12-10T03:00:01Z' },
    { validUntil: '2026-12-10T03:30:00Z' },
    { modelVersion: 'local' },
  ])('rejects invalid or forecast fields %j', (patch) => {
    expect(
      observationBatchSchema.safeParse({
        observations: [{ ...observation, ...patch }],
      }).success,
    ).toBe(false);
  });

  it.each([0, 2, 101])(
    'rejects empty, duplicate, or oversized batches (%i)',
    (count) => {
      expect(
        observationBatchSchema.safeParse({
          observations: Array(count).fill(observation),
        }).success,
      ).toBe(false);
    },
  );
});
