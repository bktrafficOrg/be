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

export const registerSchema = z
  .union([
    z.strictObject({ path: pathSchema }),
    z.strictObject({ paths: z.array(pathSchema).min(1) }),
  ])
  .transform((payload) => ({
    paths: 'paths' in payload ? payload.paths : [payload.path],
  }));

export type RegisterDto = z.output<typeof registerSchema>;
