import { z } from 'zod';

export enum AccessPolicy {
  ACCEPT_ALL = 'ACCEPT_ALL',
  WHITELIST = 'WHITELIST',
}

export enum QualityGateMode {
  ABSOLUTE = 'ABSOLUTE',
  RATIO = 'RATIO',
  BOTH = 'BOTH',
  DISABLED = 'DISABLED',
}

const cronFields = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31, allowLast: true },
  {
    min: 1,
    max: 12,
    names: 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' '),
  },
  { min: 0, max: 6, names: 'mon tue wed thu fri sat sun'.split(' ') },
];

function validCronExpression(
  expression: string,
  { min, max, names, allowLast }: (typeof cronFields)[number],
) {
  const numeric = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(expression);
  if (numeric) {
    const [, first, last, step] = numeric;
    if (first === '*' && last !== undefined) return false;
    const start = first === '*' ? min : Number(first);
    const end = Number(
      last ?? (first === '*' || step !== undefined ? max : start),
    );
    return (
      start >= min &&
      start <= end &&
      end <= max &&
      (step === undefined || (Number(step) > 0 && Number(step) <= end - start))
    );
  }
  if (allowLast && expression === 'last') return true;
  const named = /^([a-z]+)(?:-([a-z]+))?$/.exec(expression);
  if (!names || !named) return false;
  const start = names.indexOf(named[1]);
  const end = named[2] === undefined ? start : names.indexOf(named[2]);
  return start >= 0 && end >= start;
}

const cronSchema = z
  .string()
  .trim()
  .max(128)
  .refine((cron) => {
    const fields = cron.toLowerCase().split(/\s+/);
    return (
      fields.length === cronFields.length &&
      fields.every((field, index) =>
        field
          .split(',')
          .every((part) => validCronExpression(part, cronFields[index])),
      )
    );
  }, 'Use a five-field APScheduler cron expression.')
  .describe(
    'Five-field APScheduler cron expression, with Monday as numeric weekday 0.',
  );

const roundSchema = z.strictObject({
  min_clients: z.int().positive(),
  max_clients: z.int().positive(),
  round_timeout_sec: z.int().positive(),
  schedule_cron: cronSchema,
  schedule_timezone: z
    .string()
    .trim()
    .max(128)
    .regex(/^[a-z][a-z\d_+./-]*$/i)
    .refine((timeZone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone });
        return true;
      } catch {
        return false;
      }
    }, 'Use a valid IANA time zone.')
    .describe('IANA time zone.'),
});

const fedproxSchema = z.strictObject({
  proximal_mu: z.number().nonnegative(),
  learning_rate: z.number().positive(),
  local_epochs: z.int().positive(),
  batch_size: z.int().positive(),
});

const qualityGateFields = z.strictObject({
  mode: z.enum(QualityGateMode),
  max_abs_loss: z
    .number()
    .nonnegative()
    .optional()
    .describe('Required for ABSOLUTE and BOTH.'),
  max_loss_ratio_vs_baseline: z
    .number()
    .positive()
    .optional()
    .describe('Required for RATIO and BOTH.'),
});

function requireLossThresholds(
  gate: Partial<z.infer<typeof qualityGateFields>>,
  context: z.RefinementCtx,
) {
  const thresholds = {
    [QualityGateMode.ABSOLUTE]: ['max_abs_loss'],
    [QualityGateMode.RATIO]: ['max_loss_ratio_vs_baseline'],
    [QualityGateMode.BOTH]: ['max_abs_loss', 'max_loss_ratio_vs_baseline'],
    [QualityGateMode.DISABLED]: [],
  } as const;
  if (gate.mode === undefined) return;
  for (const field of thresholds[gate.mode]) {
    if (gate[field] === undefined) {
      context.addIssue({
        code: 'custom',
        path: [field],
        message: `Required for quality_gate mode ${gate.mode}.`,
      });
    }
  }
}

export const flConfigSchema = z.strictObject({
  round: roundSchema.refine(
    ({ min_clients, max_clients }) => max_clients >= min_clients,
    {
      path: ['max_clients'],
      message: 'max_clients must be at least min_clients.',
    },
  ),
  local_training_cron: cronSchema.optional(),
  local_training_epochs: z.int().positive().optional(),
  fedprox: fedproxSchema,
  quality_gate: qualityGateFields.superRefine(requireLossThresholds),
});

export const admissionModes = ['ACCEPT_ALL', 'MANUAL'] as const;
export const admissionModeSchema = z.enum(admissionModes);
export type AdmissionMode = z.infer<typeof admissionModeSchema>;

export const flConfigPatchSchema = z
  .strictObject({
    training_enabled: z.boolean().optional(),
    admissionMode: admissionModeSchema.optional(),
    round: roundSchema.partial().optional(),
    local_training_cron: cronSchema.optional(),
    local_training_epochs: z.int().positive().optional(),
    fedprox: fedproxSchema.partial().optional(),
    quality_gate: qualityGateFields
      .partial()
      .superRefine(requireLossThresholds)
      .optional()
      .describe(
        'When mode is provided, include every threshold required by that mode.',
      ),
  })
  .refine(
    ({
      training_enabled,
      admissionMode,
      local_training_cron,
      local_training_epochs,
      ...groups
    }) =>
      local_training_cron !== undefined ||
      local_training_epochs !== undefined ||
      training_enabled !== undefined ||
      admissionMode !== undefined ||
      Object.values(groups).some((group) => group && Object.keys(group).length),
    'Provide at least one configuration field.',
  );

export type FlConfig = z.infer<typeof flConfigSchema>;
export type FlConfigPatch = z.infer<typeof flConfigPatchSchema>;

export const defaultFlConfig: FlConfig = {
  round: {
    min_clients: 2,
    max_clients: 10,
    round_timeout_sec: 1800,
    schedule_cron: '0 2 * * *',
    schedule_timezone: 'Asia/Ho_Chi_Minh',
  },
  fedprox: {
    proximal_mu: 0.01,
    learning_rate: 0.001,
    local_epochs: 3,
    batch_size: 16,
  },
  quality_gate: {
    mode: QualityGateMode.BOTH,
    max_abs_loss: 50,
    max_loss_ratio_vs_baseline: 2.5,
  },
};

export type FlConfigSnapshot = FlConfig & {
  configVersion: number;
  training_enabled: boolean;
  admissionMode: AdmissionMode;
};
