import { z } from 'zod';
import { lstmModelId } from '../../../common/traffic-model.js';
import { uuid } from '../../../common/uuid.schema.js';

export const nodeParamsSchema = z.strictObject({ nodeId: uuid });

const utcDate = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .pipe(z.date());
const submissionFields = {
  nodeId: uuid,
  confidence: z.number().min(0).max(1),
  timestamp: utcDate,
  generatedAt: utcDate,
  modelVersion: z.string().trim().min(1),
  freeFlowVersion: z.int().positive(),
};

export const submissionSchema = z.strictObject({
  submissions: z
    .array(
      z.union([
        z.strictObject({
          ...submissionFields,
          speedRatio: z.number().min(0).max(1.5),
          modelId: z.literal(lstmModelId).optional(),
          originAt: utcDate.optional(),
        }),
        z.strictObject({
          ...submissionFields,
          predictedSpeed: z.number().nonnegative(),
        }),
      ]),
    )
    .min(1)
    .max(100),
});
export type SubmissionDto = z.infer<typeof submissionSchema>;
