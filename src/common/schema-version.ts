import { z } from 'zod';

export const DEFAULT_SCHEMA_VERSION = 'v1';
export const schemaVersionSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/);
