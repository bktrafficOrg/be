import { describe, expect, it } from 'vitest';
import { flConfigPatchSchema } from './fl-config.js';

describe('local training configuration', () => {
  it('accepts an independent local cron and epochs', () => {
    const patch = {
      local_training_cron: '15 4 * * mon-fri',
      local_training_epochs: 7,
    };
    expect(flConfigPatchSchema.parse(patch)).toEqual(patch);
  });

  it.each(['60 3 * * *', '0 3 * jan/2 *', '0 3 * *', null, 123])(
    'rejects invalid cron %s',
    (local_training_cron) => {
      expect(
        flConfigPatchSchema.safeParse({ local_training_cron }).success,
      ).toBe(false);
    },
  );

  it.each([0, '7', 1.5, null])(
    'rejects invalid epochs %s',
    (local_training_epochs) => {
      expect(
        flConfigPatchSchema.safeParse({ local_training_epochs }).success,
      ).toBe(false);
    },
  );
});
