import { describe, expect, it } from 'vitest';
import { validateDto } from '../../common/validate-dto.pipe.js';
import { AgentConfigDto } from '../../control-plane/agents/agent-config.dto.js';

const pipe = validateDto(AgentConfigDto);
const parse = (body: unknown): Promise<unknown> =>
  pipe.transform(body, { type: 'body' });

describe('agent configuration', () => {
  it('accepts a cron toggle-only patch and preserves false', async () => {
    await expect(parse({ autoLocalTrainEnabled: false })).resolves.toMatchObject({
      autoLocalTrainEnabled: false,
    });
  });

  it.each(['false', 0, null])('rejects a non-boolean cron toggle %s', async (value) => {
    await expect(parse({ autoLocalTrainEnabled: value })).rejects.toThrow();
  });

  it('accepts and trims a cron-only patch', async () => {
    await expect(
      parse({ localTrainingCron: ' 15 */3 * * * ' }),
    ).resolves.toMatchObject({
      localTrainingCron: '15 */3 * * *',
    });
  });

  it('accepts a single localTraining field and preserves false', async () => {
    await expect(
      parse({ localTraining: { enforceMinBuckets: false } }),
    ).resolves.toMatchObject({
      localTraining: { enforceMinBuckets: false },
    });
  });

  it.each([0, 10001, 1.5, '96', null])(
    'rejects an invalid bucket threshold %s',
    async (minTrainingBuckets) => {
      await expect(
        parse({ localTraining: { minTrainingBuckets } }),
      ).rejects.toThrow();
    },
  );

  it.each([0, '7', 1.5, null])(
    'rejects invalid epochs %s',
    async (localTrainingEpochs) => {
      await expect(parse({ localTrainingEpochs })).rejects.toThrow();
    },
  );

  it.each(['60 3 * * *', '0 3 * jan/2 *', '0 3 * *', null, 123])(
    'rejects invalid cron %s',
    async (localTrainingCron) => {
      await expect(parse({ localTrainingCron })).rejects.toThrow();
    },
  );
});
