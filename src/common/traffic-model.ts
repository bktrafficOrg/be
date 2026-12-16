import { ConflictException } from '@nestjs/common';
import { z } from 'zod';
import { DEFAULT_SCHEMA_VERSION } from './schema-version.js';

export const lstmModelId = 'lstm-v1';
export const graphModelId = 'gcn-lstm-v2';
export const trafficModelSchema = z.enum([lstmModelId, graphModelId]);
export type TrafficModelId = z.output<typeof trafficModelSchema>;

export const lstmBucketMs = 5 * 60_000;

export function modelCheckpointSchema(modelId?: TrafficModelId) {
  return modelId === lstmModelId ? lstmModelId : DEFAULT_SCHEMA_VERSION;
}

export function enforceModelNodeLimit(modelId: TrafficModelId | undefined, count: number) {
  if (modelId === lstmModelId && count > 1)
    throw new ConflictException('An LSTM V1 agent can manage only one node.');
}
