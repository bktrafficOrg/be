import { z } from 'zod';

const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
const pointSchema = z.union([
  z.strictObject({ lat: latitude, lng: longitude }),
  z.tuple([latitude, longitude]).transform(([lat, lng]) => ({ lat, lng })),
]);

const pathSchema = z
  .array(pointSchema)
  .min(2)
  .refine(
    (path) =>
      path.some(({ lat, lng }) => lat !== path[0].lat || lng !== path[0].lng),
    'Each path must contain at least two distinct points.',
  );

const singlePath = z.strictObject({ path: pathSchema });
const multiplePaths = z.strictObject({ paths: z.array(pathSchema).min(1) });

export const registerSchema = z
  .union([singlePath, multiplePaths])
  .transform((payload) => ({
    paths: 'paths' in payload ? payload.paths : [payload.path],
  }));

export type RegisterDto = z.output<typeof registerSchema>;

const agentFields = {
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  connections: z
    .array(
      z.strictObject({
        source: z.number().int().nonnegative(),
        target: z.number().int().nonnegative(),
      }),
    )
    .max(2000)
    .default([]),
};

export const provisionAgentSchema = z
  .union([singlePath.extend(agentFields), multiplePaths.extend(agentFields)])
  .transform(({ name, description, connections, ...payload }) => ({
    name,
    description,
    connections,
    paths: 'paths' in payload ? payload.paths : [payload.path],
  }))
  .refine(
    ({ paths, connections }) =>
      connections.every(
        ({ source, target }) =>
          source !== target && source < paths.length && target < paths.length,
      ),
    {
      path: ['connections'],
      message: 'Each connection must reference two different submitted paths.',
    },
  );

export type ProvisionAgentDto = z.output<typeof provisionAgentSchema>;
