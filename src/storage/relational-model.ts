import { escapeIdentifier, escapeLiteral } from 'pg';
import { Document as ModelDocument, mongo } from 'mongoose';
import {
  decode,
  isDocument,
  json,
  rowId,
  type Document,
} from './postgres-document.js';

const fieldLists: Record<string, string> = {
  users:
    'email displayName passwordResetDigest passwordResetExpiresAt passwordResetAttempts passwordResetRetryAt passwordHash googleSubject role agentQuota status authVersion',
  refresh_sessions:
    'userId authVersion tokenDigest legacyTokenDigest expiresAt',
  agents:
    'ownerId apiKeyHash flTrainingAllowed flMode shareNodeData modelId localTrainingEpochs localTrainingCron autoLocalTrainEnabled enforceMinBuckets minTrainingBuckets status name description topology hasConnections hasAliases submissionVersion monitoringSince controlPlaneConnectedAt lastSeenAt schemaVersion trainingRoundId trainingSchemaVersion trainingTimestamp trainingLoss trainingBaselineLoss trainingValidationLoss trainingMae trainingRmse createdAt updatedAt',
  nodes:
    'coordinates freeFlowSpeed freeFlowVersion freeFlowNeedsReview speedLimit roadClass lengthM',
  topology_locks: 'version',
  quota_orders:
    'orderCode userId quantity unitPrice totalAmount status checkoutUrl paymentLinkId expiresAt paidAt createdAt updatedAt',
  audit_logs: 'actorId actorType action targetId metadata createdAt',
  agent_commands: 'agentId command status expiresAt',
  node_submissions:
    'agentId nodeId speedRatio confidence timestamp rawTimestamp generatedAt modelVersion modelId originAt freeFlowVersion horizonMinutes createdAt predictedSpeed migrationIssue',
  node_observations: 'agentId nodeId observedSpeed bucketStart validUntil',
  fl_servers:
    'schemaVersion name grpcAddr accessPolicy updatedAt apiKeyHash training_enabled admissionMode configVersion appliedConfigVersion lastHeartbeat currentRoundStatus currentRoundId currentModelVersion validClientsCount min_clients max_clients round_timeout_sec schedule_cron schedule_timezone mu learning_rate local_epochs batch_size quality_mode max_loss_abs max_loss_ratio',
  fl_round_history:
    'serverId timestamp roundId roundStatus appliedConfigVersion validClientsCount modelVersion',
  fl_config_audit_logs: 'serverId changedBy timestamp oldValues newValues',
  client: 'resolution paths nodes',
};
const jsonFields = new Set(
  'topology metadata oldValues newValues paths nodes'.split(' '),
);
const bigintFields = new Set(
  'trainingRoundId agentQuota authVersion localTrainingEpochs submissionVersion freeFlowVersion version orderCode unitPrice totalAmount configVersion appliedConfigVersion validClientsCount min_clients max_clients round_timeout_sec local_epochs batch_size'.split(
    ' ',
  ),
);
const utcFields = new Set(
  'trainingTimestamp passwordResetExpiresAt passwordResetRetryAt expiresAt monitoringSince controlPlaneConnectedAt lastSeenAt timestamp rawTimestamp generatedAt originAt createdAt updatedAt paidAt bucketStart validUntil lastHeartbeat'.split(
    ' ',
  ),
);
const nullableOutput = new Set(
  'lastHeartbeat currentRoundStatus currentRoundId currentModelVersion roundId grpcAddr'.split(
    ' ',
  ),
);
const objectIdTables = new Set([
  'node_observations',
  'fl_round_history',
  'fl_config_audit_logs',
]);
const textIdTables = new Set([
  'audit_logs',
  'topology_locks',
  'node_submissions',
  ...objectIdTables,
]);
const uuidFields = new Set([
  'agentId',
  'ownerId',
  'nodeId',
  'serverId',
  'userId',
  'changedBy',
]);
const col = escapeIdentifier;

const childReads: Record<string, Record<string, string>> = {
  agents: {
    managedNodes:
      '(SELECT ARRAY(SELECT n."nodeId" FROM agent_nodes n WHERE n."agentId"=t.id ORDER BY position))',
    lastSubmissions:
      '(SELECT jsonb_object_agg(n."nodeId", n."lastSubmission") FROM agent_nodes n WHERE n."agentId"=t.id AND n."lastSubmission" IS NOT NULL)',
    nodeMonitoringSince:
      '(SELECT jsonb_object_agg(n."nodeId", n."monitoringSince") FROM agent_nodes n WHERE n."agentId"=t.id AND n."monitoringSince" IS NOT NULL)',
    draftCoverage:
      '(SELECT jsonb_object_agg(n."nodeId",n."draftCells") FROM agent_nodes n WHERE n."agentId"=t.id AND n."draftCells" IS NOT NULL)',
    draftFreeFlowSpeeds:
      '(SELECT jsonb_object_agg(n."nodeId",n."draftFreeFlowSpeed") FROM agent_nodes n WHERE n."agentId"=t.id AND n."draftFreeFlowSpeed" IS NOT NULL)',
    localTrainingHistory:
      '(SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(h) - \'agentId\') ORDER BY "trainedAt" DESC) FROM agent_local_training h WHERE h."agentId"=t.id)',
    nodeAliases:
      "(SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(a) - 'agentId' - 'position') ORDER BY position) FROM agent_node_aliases a WHERE a.\"agentId\"=t.id)",
    connections:
      "(SELECT jsonb_agg(jsonb_build_object('source',source,'target',target) ORDER BY position) FROM agent_connections c WHERE c.\"agentId\"=t.id)",
  },
  nodes: {
    h3Cells:
      'ARRAY(SELECT cell FROM node_h3_cells h WHERE h."nodeId"=t.id ORDER BY position)',
  },
  fl_servers: Object.fromEntries(
    [
      ['whitelistedAgentIds', 'whitelist'],
      ['grantedAgentIds', 'grant'],
    ].map(([key, kind]) => [
      key,
      `ARRAY(SELECT a."agentId" FROM fl_server_agent_access a WHERE a."serverId"=t.id AND kind='${kind}' ORDER BY position)`,
    ]),
  ),
};

const configGroups = {
  round: {
    min_clients: 'min_clients',
    max_clients: 'max_clients',
    round_timeout_sec: 'round_timeout_sec',
    schedule_cron: 'schedule_cron',
    schedule_timezone: 'schedule_timezone',
  },
  fedprox: {
    proximal_mu: 'mu',
    learning_rate: 'learning_rate',
    local_epochs: 'local_epochs',
    batch_size: 'batch_size',
  },
  quality_gate: {
    mode: 'quality_mode',
    max_abs_loss: 'max_loss_abs',
    max_loss_ratio_vs_baseline: 'max_loss_ratio',
  },
};

function adaptBigint(value: unknown) {
  const number = Number(value);
  if (!Number.isSafeInteger(number))
    throw new Error('Integer cannot be represented exactly by the API');
  return number;
}

const metricsColumns = {
  roundId: 'trainingRoundId',
  schemaVersion: 'trainingSchemaVersion',
  timestamp: 'trainingTimestamp',
  trainLoss: 'trainingLoss',
  baselineLoss: 'trainingBaselineLoss',
  valLoss: 'trainingValidationLoss',
  mae: 'trainingMae',
  rmse: 'trainingRmse',
};

function flatten(name: string, record: Document): Document {
  if (name === 'audit_logs')
    return { ...record, metadata: record.metadata ?? {} };
  if (name === 'agents') {
    const local =
      record.localTraining instanceof ModelDocument
        ? (record.localTraining.toObject() as unknown)
        : record.localTraining;
    const report = isDocument(record.latestTrainingMetrics)
      ? record.latestTrainingMetrics
      : {};
    return {
      ...record,
      ...(isDocument(local) ? local : {}),
      hasConnections: Array.isArray(record.connections),
      hasAliases: Array.isArray(record.nodeAliases),
      ...Object.fromEntries(
        Object.entries(metricsColumns).map(([field, column]) => [
          column,
          report[field],
        ]),
      ),
    };
  }
  if (name !== 'fl_servers') return record;
  const config =
    record.config instanceof ModelDocument
      ? (record.config.toObject() as unknown)
      : record.config;
  if (!isDocument(config)) return record;
  const flattened = { ...record };
  for (const [group, columns] of Object.entries(configGroups)) {
    const data = config[group];
    if (!isDocument(data)) continue;
    for (const [field, column] of Object.entries(columns))
      flattened[column] = data[field];
  }
  return flattened;
}

export function hydrate(name: string, row: Document): Document {
  const { id, ...fields } = row;
  const decoded: Document = {
    _id: objectIdTables.has(name) ? new mongo.ObjectId(String(id)) : id,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) {
      if (nullableOutput.has(key)) decoded[key] = null;
    } else if (key === 'lastSubmissions' || key === 'nodeMonitoringSince') {
      decoded[key] = Object.fromEntries(
        Object.entries(value as Document).map(([node, date]) => [
          node,
          new Date(String(date)),
        ]),
      );
    } else if (jsonFields.has(key)) decoded[key] = decode(value);
    else if (bigintFields.has(key)) decoded[key] = adaptBigint(value);
    else decoded[key] = value;
  }
  if (name === 'agents') {
    if (decoded.hasConnections) decoded.connections ??= [];
    if (decoded.hasAliases) decoded.nodeAliases ??= [];
    delete decoded.hasConnections;
    delete decoded.hasAliases;
    const report: Document = {};
    for (const [field, column] of Object.entries(metricsColumns)) {
      if (decoded[column] !== undefined) report[field] = decoded[column];
      delete decoded[column];
    }
    if (Object.keys(report).length) decoded.latestTrainingMetrics = report;
    if (Array.isArray(decoded.localTrainingHistory)) {
      decoded.localTrainingHistory = (
        decoded.localTrainingHistory as Document[]
      ).map((record) => ({
        ...record,
        trainedAt: new Date(String(record.trainedAt)),
      }));
    }
    const { enforceMinBuckets, minTrainingBuckets } = decoded;
    if (enforceMinBuckets !== undefined || minTrainingBuckets !== undefined) {
      decoded.localTraining = {
        ...(enforceMinBuckets !== undefined && { enforceMinBuckets }),
        ...(minTrainingBuckets !== undefined && { minTrainingBuckets }),
      };
      delete decoded.enforceMinBuckets;
      delete decoded.minTrainingBuckets;
    }
  }
  if (name === 'fl_servers') {
    decoded.config = Object.fromEntries(
      Object.entries(configGroups).map(([group, columns]) => [
        group,
        Object.fromEntries(
          Object.entries(columns).flatMap(([field, column]) => {
            const value = decoded[column];
            delete decoded[column];
            return value === undefined ? [] : [[field, value]];
          }),
        ),
      ]),
    );
  }
  return decoded;
}

type Query = (sql: string, args: unknown[]) => Promise<unknown>;

export async function writeRelational(
  query: Query,
  name: string,
  id: string,
  data: Document,
  before?: Document,
) {
  const columns = fieldLists[name].split(' ');
  const values = flatten(name, data);
  const args = columns.map((key) => {
    const value = values[key];
    if (value == null) return null;
    if (bigintFields.has(key)) return adaptBigint(value);
    if (jsonFields.has(key)) return json(value);
    if (utcFields.has(key) && !(value instanceof Date)) {
      if (typeof value !== 'string')
        throw new Error(`Expected a date for ${name}.${key}`);
      const date = new Date(value);
      if (!Number.isFinite(date.getTime()))
        throw new Error(`Invalid date for ${name}.${key}`);
      return date;
    }
    return value;
  });
  if (before) {
    await query(
      `UPDATE ${col(name)} SET ${columns.map((key, i) => `${col(key)}=$${i + 2}`).join(',')} WHERE id=$1`,
      [id, ...args],
    );
  } else {
    await query(
      `INSERT INTO ${col(name)} (id,${columns.map(col).join(',')}) VALUES (${[id, ...args].map((_, i) => `$${i + 1}`).join(',')})`,
      [id, ...args],
    );
  }

  const changed = (keys: string[]) =>
    !before || keys.some((key) => json(before[key]) !== json(data[key]));
  if (name === 'agents') {
    if (
      changed([
        'managedNodes',
        'lastSubmissions',
        'nodeMonitoringSince',
        'draftCoverage',
        'draftFreeFlowSpeeds',
      ])
    ) {
      if (changed(['managedNodes']))
        await query('DELETE FROM agent_nodes WHERE "agentId"=$1', [id]);
      const nodes = (data.managedNodes as string[] | undefined) ?? [];
      await query(
        `INSERT INTO agent_nodes ("agentId","nodeId",position,"lastSubmission","monitoringSince","draftCells","draftFreeFlowSpeed")
        SELECT $1,n.node,n.position,n.received,n.monitored,
          CASE WHEN n.coverage IS NOT NULL THEN ARRAY(SELECT jsonb_array_elements_text(n.coverage)) END,n.speed
        FROM unnest($2::uuid[],$3::timestamptz[],$4::timestamptz[],$5::jsonb[],$6::float8[]) WITH ORDINALITY AS n(node,received,monitored,coverage,speed,position)
        ON CONFLICT ("agentId","nodeId") DO UPDATE SET
          "lastSubmission"=EXCLUDED."lastSubmission", "monitoringSince"=EXCLUDED."monitoringSince",
          "draftCells"=EXCLUDED."draftCells", "draftFreeFlowSpeed"=EXCLUDED."draftFreeFlowSpeed"
        WHERE (agent_nodes."lastSubmission",agent_nodes."monitoringSince",agent_nodes."draftCells",agent_nodes."draftFreeFlowSpeed")
          IS DISTINCT FROM (EXCLUDED."lastSubmission",EXCLUDED."monitoringSince",EXCLUDED."draftCells",EXCLUDED."draftFreeFlowSpeed")`,
        [
          id,
          nodes,
          nodes.map(
            (node) =>
              (data.lastSubmissions as Document | undefined)?.[node] ?? null,
          ),
          nodes.map(
            (node) =>
              (data.nodeMonitoringSince as Document | undefined)?.[node] ??
              null,
          ),
          nodes.map(
            (node) =>
              json((data.draftCoverage as Document | undefined)?.[node]) ??
              null,
          ),
          nodes.map(
            (node) =>
              (data.draftFreeFlowSpeeds as Document | undefined)?.[node] ??
              null,
          ),
        ],
      );
    }
    if (changed(['nodeAliases'])) {
      await query('DELETE FROM agent_node_aliases WHERE "agentId"=$1', [id]);
      for (const [i, alias] of (
        (data.nodeAliases as Document[] | undefined) ?? []
      ).entries()) {
        await query(
          `INSERT INTO agent_node_aliases ("agentId",position,id,"nodeId",name,matched,coordinates)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            id,
            i + 1,
            alias.id,
            alias.nodeId,
            alias.name,
            alias.matched,
            alias.coordinates,
          ],
        );
      }
    }
    if (changed(['localTrainingHistory'])) {
      await query('DELETE FROM agent_local_training WHERE "agentId"=$1', [id]);
      for (const record of (data.localTrainingHistory as
        Document[] | undefined) ?? []) {
        await query(
          `INSERT INTO agent_local_training ("agentId","trainedAt","baseModelVersion",status,epochs,
          "samplesCount","trainLoss","valLoss",mae,rmse) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            id,
            record.trainedAt,
            record.baseModelVersion,
            record.status,
            record.epochs,
            record.samplesCount,
            record.trainLoss,
            record.valLoss,
            record.mae,
            record.rmse,
          ],
        );
      }
    }
    if (changed(['connections'])) {
      await query('DELETE FROM agent_connections WHERE "agentId"=$1', [id]);
      const edges = (data.connections as Document[] | undefined) ?? [];
      await query(
        `INSERT INTO agent_connections ("agentId",position,source,target)
        SELECT $1,position,source,target FROM unnest($2::uuid[],$3::uuid[]) WITH ORDINALITY AS c(source,target,position)`,
        [
          id,
          edges.map((edge) => edge.source),
          edges.map((edge) => edge.target),
        ],
      );
    }
  }
  if (name === 'nodes' && changed(['h3Cells'])) {
    await query('DELETE FROM node_h3_cells WHERE "nodeId"=$1', [id]);
    await query(
      `INSERT INTO node_h3_cells ("nodeId",position,cell)
      SELECT $1,position,cell FROM unnest($2::text[]) WITH ORDINALITY h(cell,position)`,
      [id, data.h3Cells ?? []],
    );
  }
  if (name === 'fl_servers') {
    for (const [field, kind] of [
      ['whitelistedAgentIds', 'whitelist'],
      ['grantedAgentIds', 'grant'],
    ]) {
      if (!changed([field])) continue;
      await query(
        'DELETE FROM fl_server_agent_access WHERE "serverId"=$1 AND kind=$2',
        [id, kind],
      );
      await query(
        `INSERT INTO fl_server_agent_access ("serverId",kind,"agentId",position)
        SELECT $1,$2,agent,position FROM unnest($3::uuid[]) WITH ORDINALITY AS a(agent,position)`,
        [id, kind, data[field] ?? []],
      );
    }
  }
}

export function selectColumns(name: string) {
  return [
    't.*',
    ...Object.entries(childReads[name] ?? {}).map(
      ([key, expression]) => `${expression} AS ${col(key)}`,
    ),
  ].join(', ');
}

const comparisons: Record<string, string> = {
  $eq: '=',
  $ne: 'IS DISTINCT FROM',
  $lt: '<',
  $lte: '<=',
  $gt: '>',
  $gte: '>=',
};

export class RelationalPredicate {
  readonly values: unknown[] = [];
  constructor(private readonly table: string) {}

  parameter(value: unknown) {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  where(filter: Document, caseInsensitive = false): string {
    const terms = Object.entries(filter).map(([path, condition]) => {
      if (path === '$or' || path === '$and') {
        if (!Array.isArray(condition))
          throw new Error(`Invalid filter ${path}`);
        return condition.length
          ? `(${condition.map((f) => this.where(f, caseInsensitive)).join(path === '$or' ? ' OR ' : ' AND ')})`
          : 'FALSE';
      }
      return this.condition(path, condition, caseInsensitive);
    });
    return terms.length ? `(${terms.join(' AND ')})` : 'TRUE';
  }

  private condition(path: string, value: unknown, caseInsensitive: boolean) {
    const [key, ...parts] = path.split('.');
    const operations =
      isDocument(value) && Object.keys(value).some((k) => k.startsWith('$'))
        ? value
        : { $eq: value };
    const member = parts.length ? undefined : this.membership(key, operations);
    if (member) return member;
    if (path === 'managedNodes.0') {
      return `${operations.$exists ? '' : 'NOT '}EXISTS (SELECT 1 FROM agent_nodes a WHERE a."agentId"=t.id)`;
    }
    if (key === 'nodeAliases' && isDocument(operations.$elemMatch)) {
      const { nodeId, coordinates } = operations.$elemMatch;
      if (!isDocument(coordinates) || coordinates.$exists !== true)
        throw new Error('Unsupported alias filter');
      return `EXISTS (SELECT 1 FROM agent_node_aliases a WHERE a."agentId"=t.id AND a."nodeId"=${this.parameter(nodeId)} AND a.coordinates IS NOT NULL)`;
    }
    if (key === 'nodeMonitoringSince' && parts.length === 1) {
      return `${operations.$exists ? '' : 'NOT '}EXISTS (
        SELECT 1 FROM agent_nodes a WHERE a."agentId"=t.id AND a."nodeId"=${this.parameter(parts[0])} AND a."monitoringSince" IS NOT NULL)`;
    }
    if (path === 'localTrainingHistory.trainedAt' && '$ne' in operations) {
      return `NOT EXISTS (SELECT 1 FROM agent_local_training h
        WHERE h."agentId"=t.id AND h."trainedAt"=${this.parameter(operations.$ne)})`;
    }
    if (key === 'latestTrainingMetrics') {
      if (parts[0] === 'timestamp')
        return `t."trainingTimestamp" < ${this.parameter(operations.$lt)}`;
      return `t."trainingTimestamp" IS ${operations.$exists ? 'NOT ' : ''}NULL`;
    }
    const usingJson = jsonFields.has(key);
    const column =
      key === '_id'
        ? 't.id'
        : `t.${col(key)}${parts.length ? `#>ARRAY[${parts.map(escapeLiteral).join(',')}]` : ''}`;
    const encode = (v: unknown) =>
      usingJson ? json(v) : key === '_id' && v != null ? rowId(v) : v;
    if (!(key === '_id' || fieldLists[this.table].split(' ').includes(key))) {
      throw new Error(`Unsupported field ${this.table}.${path}`);
    }
    if (value instanceof RegExp)
      return `${column} ~ ${this.parameter(value.source)}`;
    if (key === 'name' && caseInsensitive && typeof value === 'string')
      return `lower(${column})=lower(${this.parameter(value)}::text)`;
    return Object.entries(operations)
      .map(([op, v]) => {
        if (op === '$exists' || (op === '$eq' && v === null))
          return `${column} IS ${op === '$exists' && v ? 'NOT ' : ''}NULL`;
        if (op === '$in' && Array.isArray(v)) {
          if (!v.length) return 'FALSE';
          const cast = usingJson
            ? '::jsonb[]'
            : uuidFields.has(key) ||
                (key === '_id' && !textIdTables.has(this.table))
              ? '::uuid[]'
              : '';
          return `${column}=ANY(${this.parameter(v.map(encode))}${cast})`;
        }
        const comparison = comparisons[op];
        if (!comparison) throw new Error(`Unsupported SQL comparison ${op}`);
        return `${column} ${comparison} ${this.parameter(encode(v))}${usingJson ? '::jsonb' : ''}`;
      })
      .join(' AND ');
  }

  private membership(field: string, ops: Document): string | undefined {
    const membership = {
      managedNodes: ['agent_nodes', 'agentId', 'nodeId', 'uuid', ''],
      h3Cells: ['node_h3_cells', 'nodeId', 'cell', 'text', ''],
      whitelistedAgentIds: [
        'fl_server_agent_access',
        'serverId',
        'agentId',
        'uuid',
        " AND c.kind='whitelist'",
      ],
      grantedAgentIds: [
        'fl_server_agent_access',
        'serverId',
        'agentId',
        'uuid',
        " AND c.kind='grant'",
      ],
    }[field];
    if (!membership) return undefined;
    const [table, parent, member, type, suffix] = membership;
    const from = `FROM ${table} c WHERE c.${col(parent)}=t.id${suffix}`;
    if (Array.isArray(ops.$all)) {
      return `NOT EXISTS (SELECT 1 FROM unnest(${this.parameter(ops.$all)}::${type}[]) v
        WHERE NOT EXISTS (SELECT 1 ${from} AND c.${col(member)}=v))`;
    }
    if (Array.isArray(ops.$in))
      return `EXISTS (SELECT 1 ${from} AND c.${col(member)}=ANY(${this.parameter(ops.$in)}::${type}[]))`;
    if (typeof ops.$eq === 'string')
      return `EXISTS (SELECT 1 ${from} AND c.${col(member)}=${this.parameter(ops.$eq)})`;
    throw new Error(`Unsupported membership filter ${field}`);
  }
}
