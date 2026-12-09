import { z } from 'zod';
import { cronSchema } from '../../common/cron.schema.js';
import { flModes } from '../../control-plane/agents/entities/agent.entity.js';

export const flModeSchema = z.enum(flModes);

const localTrainingEpochsSchema = z.int().positive();
export const agentConfigSchema = z
  .strictObject({
    flMode: flModeSchema.optional(),
    localTrainingEpochs: localTrainingEpochsSchema.optional(),
    localTrainingCron: cronSchema.optional(),
  })
  .refine(
    ({ flMode, localTrainingEpochs, localTrainingCron }) =>
      flMode !== undefined ||
      localTrainingEpochs !== undefined ||
      localTrainingCron !== undefined,
  );
export type AgentConfigDto = z.output<typeof agentConfigSchema>;

const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
const pointSchema = z.union([
  z.strictObject({ lat: latitude, lng: longitude }),
  z.tuple([latitude, longitude]).transform(([lat, lng]) => ({ lat, lng })),
]);

export const pathSchema = z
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

const freeFlowSpeed = z.number().positive().optional();
export const nodeNameSchema = z.string().trim().min(1).max(100);
const namedRoute = singlePath.extend({
  nodeName: nodeNameSchema,
  freeFlowSpeed,
});
const singleAgentRoute = namedRoute.partial({ nodeName: true });

export const registerAgentRoutesSchema = z
  .union([
    singleAgentRoute,
    multiplePaths,
    z.strictObject({ nodes: z.array(namedRoute).min(1) }),
  ])
  .transform((payload): z.output<typeof singleAgentRoute>[] => {
    if ('nodes' in payload) return payload.nodes;
    if ('paths' in payload) return payload.paths.map((path) => ({ path }));
    return [payload];
  });

export type RegisterAgentRoutesDto = z.output<typeof registerAgentRoutesSchema>;

const agentFields = {
  flMode: flModeSchema.optional(),
  localTrainingEpochs: localTrainingEpochsSchema.optional(),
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

const namedNode = z.strictObject({
  id: z
    .string()
    .max(32)
    .regex(/^node_\d+$/),
  name: nodeNameSchema,
  path: pathSchema,
});

export const draftAgentSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: agentFields.description,
  flMode: agentFields.flMode,
  localTrainingEpochs: agentFields.localTrainingEpochs,
});
export const draftNodeSchema = namedNode
  .pick({ name: true, path: true })
  .extend({ freeFlowSpeed });
export type DraftAgentDto = z.output<typeof draftAgentSchema>;
export type DraftNodeDto = z.output<typeof draftNodeSchema>;

export const provisionAgentSchema = z
  .union([
    singlePath.extend(agentFields),
    multiplePaths.extend(agentFields),
    z.strictObject({ ...agentFields, nodes: z.array(namedNode).min(1) }),
  ])
  .transform(
    ({
      name,
      description,
      connections,
      flMode,
      localTrainingEpochs,
      ...payload
    }) => {
      const aliases =
        'nodes' in payload
          ? payload.nodes.map(({ id, name }) => ({ id, name }))
          : [];
      const paths =
        'nodes' in payload
          ? payload.nodes.map(({ path }) => path)
          : 'paths' in payload
            ? payload.paths
            : [payload.path];
      return {
        name,
        description,
        connections,
        paths,
        aliases,
        flMode,
        ...(localTrainingEpochs !== undefined && { localTrainingEpochs }),
      };
    },
  )
  .refine(
    ({ aliases }) =>
      new Set(aliases.map(({ id }) => id)).size === aliases.length,
    {
      path: ['nodes'],
      message: 'Node IDs must be unique within the agent.',
    },
  )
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
