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
    const requestedTimeMs =
      typeof requestedTime === 'number'
        ? requestedTime
        : new Date(requestedTime).getTime();
    const bucketMs = this.config.forecastTimeBucketMs;
    const targetBucketMs = Math.round(requestedTimeMs / bucketMs) * bucketMs;
    const targetTimestamp = new Date(targetBucketMs);

    if (
      !Number.isFinite(new Date(requestedTimeMs).getTime()) ||
      !Number.isFinite(targetTimestamp.getTime())
    ) {
      throw new BadRequestException('Invalid forecast timestamp.');
    }
    return { targetBucketMs, targetTimestamp };
  }
}
