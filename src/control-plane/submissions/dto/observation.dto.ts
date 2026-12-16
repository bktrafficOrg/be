import { z } from 'zod';
import { lstmBucketMs } from '../../../common/traffic-model.js';
import { uuid } from '../../../common/uuid.schema.js';

export const OBSERVATION_BUCKET_MS = 900_000;
const date = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));

export const observationBatchSchema = z
  .strictObject({
    observations: z
      .array(
        z.strictObject({
          nodeId: uuid,
          observedSpeed: z.number().nonnegative(),
          bucketStart: date,
          validUntil: date,
        }),
      )
      .min(1)
      .max(100),
  })
  .superRefine(({ observations }, context) => {
    const keys = new Set<string>();
    observations.forEach(({ nodeId, bucketStart, validUntil }, index) => {
      const start = bucketStart.getTime();
      const duration = validUntil.getTime() - start;
      const key = `${nodeId}:${start}:${duration}`;
      if (
        ![lstmBucketMs, OBSERVATION_BUCKET_MS].includes(duration) || start % duration !== 0
      ) {
        context.addIssue({
          code: 'custom',
          path: ['observations', index],
          message: 'Expected a 5- or 15-minute bucket aligned to the UTC grid.',
        });
      }
      if (keys.has(key)) {
        context.addIssue({
          code: 'custom',
          path: ['observations', index],
          message: 'Duplicate node and bucket.',
        });
      }
      keys.add(key);
    });
  });

export type ObservationBatch = z.output<typeof observationBatchSchema>;
