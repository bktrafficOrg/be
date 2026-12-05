import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { gridDistance, gridPathCells, latLngToCell } from 'h3-js';
import { applicationConfig } from '../config/application.config.js';
import type { RegisterDto } from './dto/register.dto.js';
import { RedisCoverageCache } from './storage/redis-coverage.cache.js';

@Injectable()
export class H3CoverageService {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(RedisCoverageCache) private readonly cache: RedisCoverageCache,
  ) {}

  async getCellsByPath(paths: RegisterDto['paths']) {
    const { maxPoints, maxTraversedCells, resolution } = this.config.topology;
    const totalPoints = paths.reduce((count, path) => count + path.length, 0);
    if (totalPoints > maxPoints) {
      throw new BadRequestException(
        `A registration may contain at most ${maxPoints} points.`,
      );
    }

    const digest = createHash('sha256')
      .update(JSON.stringify([resolution, maxTraversedCells, paths]))
      .digest('hex');
    const key = `topology:coverage:v2:${digest}`;
    const cached = await this.cache.get(key);
    if (cached?.length === paths.length) {
      return cached;
    }
    const cellsByPath = this.calculateCellsByPath(paths);
    await this.cache.set(key, cellsByPath);
    return cellsByPath;
  }

  private calculateCellsByPath(paths: RegisterDto['paths']) {
    const { resolution, maxTraversedCells } = this.config.topology;
    let remainingCells = maxTraversedCells;

    return paths.map((path, pathIndex) => {
      const endpoints = path.map(({ lat, lng }) =>
        latLngToCell(lat, lng, resolution),
      );
      const cells = [endpoints[0]];
      for (let i = 1; i < endpoints.length; i++) {
        const start = endpoints[i - 1];
        const end = endpoints[i];
        // Walk in a consistent direction when the same segment is reversed.
        const [origin, destination] =
          start <= end ? [start, end] : [end, start];
        const segmentError = () =>
          new UnprocessableEntityException(
            `Cannot map path ${pathIndex + 1}, segment ${i} to H3 cells. Add intermediate points.`,
          );

        let count: number;
        try {
          count = gridDistance(origin, destination) + 1;
        } catch {
          throw segmentError();
        }
        if (count > remainingCells) {
          throw new UnprocessableEntityException(
            `Each registration may traverse at most ${maxTraversedCells} H3 cells including repeats.`,
          );
        }
        remainingCells -= count;

        let segmentCells: string[];
        try {
          segmentCells = gridPathCells(origin, destination);
        } catch {
          throw segmentError();
        }
        if (segmentCells.length !== count) {
          throw segmentError();
        }
        if (start !== origin) {
          segmentCells.reverse();
        }
        // The first cell is already present at the previous leg's endpoint.
        for (const cell of segmentCells.slice(1)) {
          cells.push(cell);
        }
      }
      return cells;
    });
  }
}
