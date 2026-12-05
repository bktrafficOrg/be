import { Test } from '@nestjs/testing';
import { cellToLatLng, gridDisk, latLngToCell } from 'h3-js';
import {
  applicationConfig,
  parseApplicationConfig,
} from '../config/application.config.js';
import { H3CoverageService } from './h3-coverage.service.js';
import { RedisCoverageCache } from './storage/redis-coverage.cache.js';

const adjacentCells = gridDisk(latLngToCell(10.771, 106.657, 12), 1).slice(
  0,
  2,
);
const path = adjacentCells.map((cell) => {
  const [lat, lng] = cellToLatLng(cell);
  return { lat, lng };
});

async function setup(env: NodeJS.ProcessEnv = {}) {
  const cache = {
    get: vi
      .fn<(key: string) => Promise<string[][] | undefined>>()
      .mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
  };
  const module = await Test.createTestingModule({
    providers: [
      H3CoverageService,
      { provide: applicationConfig.KEY, useValue: parseApplicationConfig(env) },
      { provide: RedisCoverageCache, useValue: cache },
    ],
  }).compile();
  onTestFinished(() => module.close());
  return { service: module.get(H3CoverageService), cache };
}

describe('H3CoverageService', () => {
  it('preserves traversal order and reuses cached results', async () => {
    const { service, cache } = await setup();
    const routes = [[...path, path[0]], path.toReversed()];
    const coverage = [
      [...adjacentCells, adjacentCells[0]],
      adjacentCells.toReversed(),
    ];

    await expect(service.getCellsByPath(routes)).resolves.toEqual(coverage);
    expect(cache.set).toHaveBeenCalledWith(
      cache.get.mock.calls[0][0],
      coverage,
    );
    cache.get.mockResolvedValue(coverage);
    await expect(service.getCellsByPath(routes)).resolves.toEqual(coverage);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it('reports unmappable segments', async () => {
    const { service } = await setup();
    await expect(
      service.getCellsByPath([path, [path[0], { lat: 50, lng: 0 }]]),
    ).rejects.toThrow('Cannot map path 2, segment 1 to H3 cells.');
  });

  it('enforces the coordinate and traversed-cell limits', async () => {
    const { service } = await setup({
      TOPOLOGY_MAX_POINTS: '3',
      TOPOLOGY_MAX_TRAVERSED_CELLS: '3',
    });
    await expect(service.getCellsByPath([path, path])).rejects.toThrow(
      'at most 3 points',
    );
    await expect(service.getCellsByPath([[...path, path[0]]])).rejects.toThrow(
      'at most 3 H3 cells',
    );
  });
});
