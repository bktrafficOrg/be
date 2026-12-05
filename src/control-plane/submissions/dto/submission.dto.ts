import { z } from 'zod';
import { uuid } from '../../../common/uuid.schema.js';

export const nodeParamsSchema = z.strictObject({ nodeId: uuid });

export const submissionSchema = z.strictObject({
  submissions: z
    .array(
      z.strictObject({
        nodeId: uuid,
        predictedSpeed: z.number().nonnegative(),
        confidence: z.number().min(0).max(1),
        timestamp: z.iso
          .datetime({ offset: true })
          .transform((value) => new Date(value)),
      }),
    )
    .min(1)
    .max(100),
});
export type SubmissionDto = z.infer<typeof submissionSchema>;
