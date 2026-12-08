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
