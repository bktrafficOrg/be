import { randomUUID } from 'node:crypto';
import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import type { Connection, Model } from 'mongoose';
import { AppModule } from '../../app.module.js';
import { applicationConfig } from '../../config/application.config.js';
import { registerSchema, type RegisterDto } from '../dto/register.dto.js';
import {
  AgentEntity,
  AgentStatus,
} from '../../control-plane/agents/entities/agent.entity.js';
import type { NodeEntity } from '../entities/node.entity.js';
import { decode } from '../../storage/postgres-document.js';
import { postgresFor } from '../../storage/postgres-storage.js';
import { H3CoverageService } from '../h3-coverage.service.js';
import { RegistrationRepository } from './registration.repository.js';

type LegacyAgent = {
  _id: string;
  resolution: number;
  paths?: RegisterDto['paths'];
  nodes?: Pick<NodeEntity, 'h3Cells' | 'coordinates'>[];
};

const app = await NestFactory.createApplicationContext(AppModule);
try {
  const connection = app.get<Connection>(getConnectionToken());
  const agents = app.get<Model<AgentEntity>>(getModelToken(AgentEntity.name));
  const repository = app.get(RegistrationRepository);
  const coverage = app.get(H3CoverageService);
  const config = app.get<ConfigType<typeof applicationConfig>>(
    applicationConfig.KEY,
  );

  let imported = 0;
  let skipped = 0;
  const legacyAgents = await postgresFor(connection).query<LegacyAgent>(
    'SELECT id AS "_id", resolution, paths, nodes FROM client ORDER BY id',
  );
  for (const row of legacyAgents) {
    const legacy = decode<LegacyAgent>(row);
    if (await agents.exists({ _id: legacy._id })) {
      skipped++;
      continue;
    }

    if (legacy.resolution !== config.topology.resolution) {
      throw new Error(
        `Agent ${legacy._id} uses H3 resolution ${legacy.resolution}. Match H3RESOLUTION before importing.`,
      );
    }

    const sourceNodes = legacy.nodes?.length
      ? legacy.nodes
      : await calculateNodes(legacy.paths);
    const nodes = sourceNodes.map<NodeEntity>((node) => ({
      _id: randomUUID(),
      h3Cells: node.h3Cells,
      coordinates: node.coordinates,
    }));

    const inserted = await repository.mutateGraph(async (session) => {
      if (await agents.exists({ _id: legacy._id }).session(session))
        return false;
      await repository.importLegacyRegistration(
        { _id: legacy._id, managedNodes: nodes.map((node) => node._id) },
        nodes,
        session,
      );
      return true;
    });
    if (inserted) imported++;
    else skipped++;
  }

  async function calculateNodes(input: LegacyAgent['paths']) {
    const { paths } = registerSchema.parse({ paths: input });
    const cellsByPath = await coverage.getCellsByPath(paths);
    return cellsByPath.map((h3Cells, index) => ({
      h3Cells,
      coordinates: paths[index].map(({ lat, lng }): [number, number] => [
        lat,
        lng,
      ]),
    }));
  }

  await agents.updateMany(
    { status: { $exists: false } },
    { $set: { status: AgentStatus.REVOKED } },
  );

  console.log(
    `Imported ${imported} agent(s), skipped ${skipped} existing agent(s).`,
  );
} finally {
  await app.close();
}
