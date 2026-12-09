import { describe, expect, it } from 'vitest';
import { flConfigPatchSchema } from './fl-config.js';

describe('FL configuration', () => {
  it.each([{ local_training_cron: '0 3 * * *' }, { local_training_epochs: 5 }])(
    'rejects agent settings %j',
    (patch) => {
      expect(
        flConfigPatchSchema.safeParse({ training_enabled: true, ...patch })
          .success,
      ).toBe(false);
    },
  );
});
