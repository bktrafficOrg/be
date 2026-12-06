import { randomUUID } from 'node:crypto';
import { submissionSchema } from './submission.dto.js';

describe('submissionSchema', () => {
  const valid = {
    nodeId: randomUUID(),
    speedRatio: 0.65,
    confidence: 0.9,
    timestamp: '2026-12-06T10:30:07+00:00',
    generatedAt: '2026-12-06T10:25:00Z',
    modelVersion: 'v1',
    freeFlowVersion: 1,
  };
  const parse = (row: unknown) =>
    submissionSchema.safeParse({ submissions: [row] });

  it('parses timestamp offsets into dates and accepts a deprecated speed with metadata', () => {
    expect(parse(valid).data?.submissions[0].timestamp.toISOString()).toBe(
      '2026-12-06T10:30:07.000Z',
    );
    const { speedRatio: _, ...legacy } = valid;
    expect(parse({ ...legacy, predictedSpeed: 26 }).success).toBe(true);
  });

  it.each([-0.01, 1.51])(
    'rejects ratio %s outside the allowed range',
    (speedRatio) => {
      expect(parse({ ...valid, speedRatio }).success).toBe(false);
    },
  );

  it.each(['generatedAt', 'modelVersion', 'freeFlowVersion'] as const)(
    'requires %s',
    (key) => {
      const missing: Partial<typeof valid> = { ...valid };
      delete missing[key];
      expect(parse(missing).success).toBe(false);
    },
  );

  it('rejects client-computed or unknown fields', () => {
    expect(parse({ ...valid, horizonMinutes: 5 }).success).toBe(false);
    expect(parse({ ...valid, rawTimestamp: valid.timestamp }).success).toBe(
      false,
    );
  });
});
