import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { mongo } from 'mongoose';
import { parseApplicationConfig } from '../../config/application.config.js';
import { resolveForecastTimeBucket } from '../../forecast/forecast.service.js';
import {
  submissionForecastIndex,
  submissionIdentityIndex,
  submissionIdentityOptions,
  type NodeSubmissionEntity,
} from '../submissions/entities/node-submission.entity.js';

type HistoricalSubmission = Partial<NodeSubmissionEntity> & {
  _id: string;
  predictedSpeed?: number;
  migrationIssue?: string;
};

export async function migrateForecasts(
  db: mongo.Db,
  config: ReturnType<typeof parseApplicationConfig>,
) {
  const nodes = db.collection<{
    _id: string;
    freeFlowSpeed?: number | null;
    freeFlowVersion?: number | null;
    freeFlowNeedsReview?: boolean;
  }>('nodes');
  const submissions = db.collection<HistoricalSubmission>('node_submissions');
  await submissions.createIndex(submissionForecastIndex);
  const defaults = await nodes.updateMany(
    { freeFlowSpeed: null },
    {
      $set: {
        freeFlowSpeed: config.forecast.defaultFreeFlowSpeed,
        freeFlowNeedsReview: true,
      },
    },
  );
  await nodes.updateMany(
    { freeFlowVersion: null },
    { $set: { freeFlowVersion: 1 } },
  );

  let migrated = 0;
  let quarantined = 0;
  let duplicates = 0;
  const cursor = submissions.find(
    { rawTimestamp: { $exists: false }, migrationIssue: { $exists: false } },
    { sort: { _id: -1 } },
  );
  for await (const row of cursor) {
    const rawTimestamp =
      row.timestamp instanceof Date && Number.isFinite(row.timestamp.getTime())
        ? row.timestamp
        : undefined;
    const generatedAt = row.generatedAt ?? row.createdAt;
    const timestamp =
      rawTimestamp &&
      resolveForecastTimeBucket(rawTimestamp, config.forecastTimeBucketMs)
        .targetTimestamp;
    const node = row.nodeId && (await nodes.findOne({ _id: row.nodeId }));
    const freeFlowVersion =
      row.freeFlowVersion ?? (node || undefined)?.freeFlowVersion;
    const speedRatio =
      row.speedRatio ??
      (node && node.freeFlowSpeed && row.predictedSpeed !== undefined
        ? Math.min(1.5, row.predictedSpeed / node.freeFlowSpeed)
        : undefined);
    if (
      !row.agentId ||
      !row.nodeId ||
      !node ||
      !rawTimestamp ||
      !timestamp ||
      !(generatedAt instanceof Date) ||
      !Number.isFinite(generatedAt.getTime()) ||
      !(row.createdAt instanceof Date) ||
      generatedAt >= timestamp ||
      !freeFlowVersion ||
      speedRatio === undefined ||
      !Number.isFinite(speedRatio) ||
      speedRatio < 0 ||
      speedRatio > 1.5
    ) {
      await submissions.updateOne(
        { _id: row._id },
        {
          $set: {
            migrationIssue: 'MISSING_METADATA_OR_INVALID_HORIZON',
            ...(rawTimestamp && { rawTimestamp, timestamp }),
          },
          $unset: { speedRatio: '' },
        },
      );
      quarantined++;
      continue;
    }

    const identity = {
      agentId: row.agentId,
      nodeId: row.nodeId,
      timestamp,
      generatedAt,
    };
    // Before creating the unique index, keep the stable winner of each full identity.
    // Distinct generatedAt values are separate runs and are retained for the map.
    const result = await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const collisions = {
          ...identity,
          speedRatio: { $gte: 0 },
          _id: { $ne: row._id },
        };
        const existing = await submissions.findOne(collisions, {
          session,
          sort: { _id: -1 },
        });
        if (existing && existing._id > row._id) {
          const { deletedCount } = await submissions.deleteOne(
            { _id: row._id },
            { session },
          );
          return { migrated: 0, duplicates: deletedCount };
        }
        const { deletedCount } = await submissions.deleteMany(collisions, {
          session,
        });
        await submissions.updateOne(
          { _id: row._id },
          {
            $set: {
              ...identity,
              rawTimestamp,
              speedRatio,
              freeFlowVersion,
              modelVersion: row.modelVersion ?? 'legacy',
              horizonMinutes:
                (timestamp.getTime() - generatedAt.getTime()) / 60_000,
            },
            $unset: { predictedSpeed: '' },
          },
          { session },
        );
        return { migrated: 1, duplicates: deletedCount };
      }),
    );
    duplicates += result.duplicates;
    migrated += result.migrated;
  }

  await submissions.createIndex(
    submissionIdentityIndex,
    submissionIdentityOptions,
  );
  if (await submissions.indexExists('timestamp_1')) {
    await submissions.dropIndex('timestamp_1');
  }
  return {
    defaultedNodes: defaults.modifiedCount,
    migrated,
    quarantined,
    duplicates,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (existsSync('.env')) process.loadEnvFile();
  const config = parseApplicationConfig(process.env);
  const client = new mongo.MongoClient(config.mongo.uri, {
    serverSelectionTimeoutMS: config.mongo.timeoutMs,
    writeConcern: { w: 'majority' },
  });
  try {
    await client.connect();
    console.log(await migrateForecasts(client.db(), config));
  } finally {
    await client.close();
  }
}
