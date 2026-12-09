import { describe, expect, it } from 'vitest';
import { agentConfigSchema } from './register.dto.js';

describe('agent configuration', () => {
  it('accepts and trims a cron-only patch', () => {
    expect(
      agentConfigSchema.parse({ localTrainingCron: ' 15 */3 * * * ' }),
    ).toEqual({
      localTrainingCron: '15 */3 * * *',
    });
  });

  it.each([0, '7', 1.5, null])(
    'rejects invalid epochs %s',
    (localTrainingEpochs) => {
      expect(agentConfigSchema.safeParse({ localTrainingEpochs }).success).toBe(
        false,
      );
    },
  );

  it.each(['60 3 * * *', '0 3 * jan/2 *', '0 3 * *', null, 123])(
    'rejects invalid cron %s',
    (localTrainingCron) => {
      expect(agentConfigSchema.safeParse({ localTrainingCron }).success).toBe(
        false,
      );
    },
  );
});
