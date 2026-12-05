import { BadRequestException } from '@nestjs/common';
import { parseApplicationConfig } from '../config/application.config.js';
import { ForecastService } from './forecast.service.js';

describe('ForecastService', () => {
  const service = new ForecastService(
    parseApplicationConfig({ FORECAST_TIME_BUCKET_MS: '120000' }),
  );

  it.each([119_999, new Date(119_999), '1970-01-01T00:01:59.999Z'])(
    'rounds %s to the same bucket',
    (timestamp) => {
      expect(service.resolveTimeBucket(timestamp)).toEqual({
        targetBucketMs: 120_000,
        targetTimestamp: new Date(120_000),
      });
    },
  );

  it('rounds down before the midpoint and up at the midpoint', () => {
    expect(service.resolveTimeBucket(59_999).targetBucketMs).toBe(0);
    expect(service.resolveTimeBucket(60_000).targetBucketMs).toBe(120_000);
  });

  it.each(['invalid', Infinity, new Date(NaN), Number.MAX_SAFE_INTEGER])(
    'rejects an invalid date (%s)',
    (timestamp) => {
      expect(() => service.resolveTimeBucket(timestamp)).toThrow(
        BadRequestException,
      );
    },
  );
});
