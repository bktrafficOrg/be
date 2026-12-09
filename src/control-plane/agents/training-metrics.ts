import { z } from 'zod';

export const trainingMetricsSchema = z.strictObject({
  roundId: z.number().int().positive(),
  schemaVersion: z.string().trim().min(1).max(32),
  timestamp: z.iso.datetime(),
  trainLoss: z.number().nonnegative(),
  baselineLoss: z.number().nonnegative().optional(),
  valLoss: z.number().nonnegative().optional(),
  mae: z.number().nonnegative().optional(),
  rmse: z.number().nonnegative().optional(),
});

export type TrainingMetricsReport = z.output<typeof trainingMetricsSchema>;
export type TrainingMetrics = Omit<TrainingMetricsReport, 'timestamp'> & {
  timestamp: Date;
};

const localTrainingFields = {
  baseModelVersion: z.string().trim().min(1).max(128),
  trainedAt: z.iso.datetime(),
};

export const localTrainingMetricsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    ...localTrainingFields,
    status: z.literal('completed'),
    epochs: z.number().int().positive(),
    samplesCount: z.number().int().positive(),
    trainLoss: z.number().nonnegative(),
    valLoss: z.number().nonnegative().optional(),
    mae: z.number().nonnegative(),
    rmse: z.number().nonnegative(),
  }),
  z.strictObject({
    ...localTrainingFields,
    status: z.literal('skipped'),
    epochs: z.literal(0),
    samplesCount: z.literal(0),
  }),
]);

export type LocalTrainingMetricsReport = z.output<typeof localTrainingMetricsSchema>;
type StoredLocalMetrics<T> = T extends { trainedAt: string }
  ? Omit<T, 'trainedAt'> & { trainedAt: Date }
  : never;
export type LocalTrainingMetrics = StoredLocalMetrics<LocalTrainingMetricsReport>;
