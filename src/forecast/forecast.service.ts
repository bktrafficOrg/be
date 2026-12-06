import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { applicationConfig } from '../config/application.config.js';

@Injectable()
export class ForecastService {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
  ) {}

  resolveTimeBucket(requestedTime: string | Date | number): {
    targetBucketMs: number;
    targetTimestamp: Date;
  } {
    return resolveForecastTimeBucket(
      requestedTime,
      this.config.forecastTimeBucketMs,
    );
  }
}

export function resolveForecastTimeBucket(
  requestedTime: string | Date | number,
  bucketMs: number,
) {
  const requestedTimeMs = new Date(requestedTime).getTime();
  const targetBucketMs = Math.round(requestedTimeMs / bucketMs) * bucketMs;
  const targetTimestamp = new Date(targetBucketMs);

  if (!Number.isFinite(targetTimestamp.getTime())) {
    throw new BadRequestException('Invalid forecast timestamp.');
  }
  return { targetBucketMs, targetTimestamp };
}
