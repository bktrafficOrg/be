import { randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { ClientSession } from 'mongoose';
import { applicationConfig } from '../config/application.config.js';
import type { RegisterDto } from './dto/register.dto.js';
import type { NodeEntity } from './entities/node.entity.js';
import { H3CoverageService } from './h3-coverage.service.js';
import {
  MongoRegistrationRepository,
  type TopologyRegistrationPlan,
} from './storage/mongo-registration.repository.js';

@Injectable()
export class TopologyPlanner {
  constructor(
    @Inject(applicationConfig.KEY)
    private readonly config: ConfigType<typeof applicationConfig>,
    @Inject(H3CoverageService) private readonly h3Coverage: H3CoverageService,
    @Inject(MongoRegistrationRepository)
    private readonly registrations: MongoRegistrationRepository,
  ) {}

  prepare({ paths }: RegisterDto) {
    return this.h3Coverage.getCellsByPath(paths);
  }

  async match(
    { paths }: RegisterDto,
    cellsByPath: string[][],
    session: ClientSession,
    allowCoveredPaths = false,
  ): Promise<TopologyRegistrationPlan> {
    const { overlapThreshold } = this.config.topology;
    const requestedCells = new Set(cellsByPath.flat());
    const candidates = await this.registrations.findCandidates(
      [...requestedCells],
      session,
    );
    const candidateIdsByCell = new Map<string, Set<string>>();
    for (const candidate of candidates) {
      for (const cell of candidate.h3Cells) {
        if (!requestedCells.has(cell)) continue;
        let nodeIds = candidateIdsByCell.get(cell);
        if (!nodeIds) {
          nodeIds = new Set();
          candidateIdsByCell.set(cell, nodeIds);
        }
        nodeIds.add(candidate._id);
      }
    }

    const newNodes: NodeEntity[] = [];
    const extendedNodes = new Map<string, Set<string>>();
    const pathNodeIds: string[] = [];
    for (const [index, h3Cells] of cellsByPath.entries()) {
      const pathCells = new Set(h3Cells);
      const overlapCounts = new Map<string, number>();
      for (const cell of pathCells) {
        for (const nodeId of candidateIdsByCell.get(cell) ?? []) {
          overlapCounts.set(nodeId, (overlapCounts.get(nodeId) ?? 0) + 1);
        }
      }

      let bestNodeId: string | undefined;
      let bestOverlap = 0;
      for (const [nodeId, intersectionSize] of overlapCounts) {
        const overlap = intersectionSize / pathCells.size;
        if (
          overlap > bestOverlap ||
          (overlap === bestOverlap &&
            bestNodeId !== undefined &&
            nodeId < bestNodeId)
        ) {
          bestNodeId = nodeId;
          bestOverlap = overlap;
        }
      }

      if (bestNodeId && bestOverlap >= overlapThreshold) {
        pathNodeIds.push(bestNodeId);
        for (const cell of pathCells) {
          if (candidateIdsByCell.get(cell)?.has(bestNodeId)) continue;
          let additions = extendedNodes.get(bestNodeId);
          if (!additions) {
            additions = new Set();
            extendedNodes.set(bestNodeId, additions);
          }
          additions.add(cell);
        }
        continue;
      }

      const node: NodeEntity = {
        _id: randomUUID(),
        h3Cells,
        coordinates: paths[index].map(({ lat, lng }) => [lat, lng]),
      };
      newNodes.push(node);
      pathNodeIds.push(node._id);
    }

    if (
      !allowCoveredPaths &&
      newNodes.length === 0 &&
      extendedNodes.size === 0
    ) {
      throw new ConflictException(
        'Every submitted path is already covered by a matching node.',
      );
    }

    return {
      nodeIds: [...new Set(pathNodeIds)],
      pathNodeIds,
      newNodes,
      extendedNodes,
    };
  }
}
