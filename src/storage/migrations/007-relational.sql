-- Stage and validate in a single transaction. The migration renames the old
-- tables to legacy_v6_* and promotes these tables before loading rows.
CREATE TABLE v7_users (
  id uuid PRIMARY KEY, email text NOT NULL UNIQUE, "displayName" text,
  "passwordResetDigest" text UNIQUE, "passwordResetExpiresAt" timestamptz,
  "passwordResetAttempts" integer CHECK ("passwordResetAttempts" >= 0),
  "passwordResetRetryAt" timestamptz, "passwordHash" text, "googleSubject" text UNIQUE,
  role text NOT NULL CHECK (role IN ('USER','COLLABORATOR','ADMIN')),
  "agentQuota" bigint NOT NULL CHECK ("agentQuota" BETWEEN 0 AND 9007199254740991),
  status text NOT NULL CHECK (status IN ('ACTIVE','SUSPENDED')),
  "authVersion" bigint NOT NULL CHECK ("authVersion" BETWEEN 0 AND 9007199254740991)
);
CREATE TABLE v7_refresh_sessions (
  id uuid PRIMARY KEY, "userId" uuid NOT NULL, "authVersion" bigint NOT NULL,
  "tokenDigest" text NOT NULL UNIQUE, "legacyTokenDigest" text, "expiresAt" timestamptz NOT NULL
);
CREATE TABLE v7_agents (
  id uuid PRIMARY KEY, "ownerId" uuid, "apiKeyHash" text, "flTrainingAllowed" boolean,
  "flMode" text CHECK ("flMode" IN ('PUBLIC','PRIVATE')),
  "shareNodeData" boolean,
  "localTrainingEpochs" bigint CHECK ("localTrainingEpochs" BETWEEN 1 AND 9007199254740991),
  "localTrainingCron" text, "autoLocalTrainEnabled" boolean,
  "enforceMinBuckets" boolean, "minTrainingBuckets" integer CHECK ("minTrainingBuckets" BETWEEN 1 AND 10000),
  status text NOT NULL CHECK (status IN ('DRAFT','ONLINE','OFFLINE','PAUSED','REVOKED')),
  name text, description text, topology jsonb,
  "hasConnections" boolean NOT NULL, "hasAliases" boolean NOT NULL,
  "submissionVersion" bigint CHECK ("submissionVersion" BETWEEN 0 AND 9007199254740991),
  "monitoringSince" timestamptz, "controlPlaneConnectedAt" timestamptz,
  "lastSeenAt" timestamptz, "schemaVersion" text,
  "trainingRoundId" bigint, "trainingSchemaVersion" text, "trainingTimestamp" timestamptz,
  "trainingLoss" double precision, "trainingBaselineLoss" double precision,
  "trainingValidationLoss" double precision, "trainingMae" double precision, "trainingRmse" double precision,
  "createdAt" timestamptz, "updatedAt" timestamptz
);
CREATE TABLE v7_nodes (
  id uuid PRIMARY KEY, coordinates double precision[][],
  "freeFlowSpeed" double precision CHECK ("freeFlowSpeed" > 0),
  "freeFlowVersion" bigint CHECK ("freeFlowVersion" BETWEEN 1 AND 9007199254740991),
  "freeFlowNeedsReview" boolean, "speedLimit" double precision CHECK ("speedLimit" > 0),
  "roadClass" text, "lengthM" double precision CHECK ("lengthM" > 0)
);
CREATE TABLE v7_topology_locks (
  id text COLLATE "C" PRIMARY KEY, version bigint NOT NULL CHECK (version >= 0)
);
CREATE TABLE v7_quota_orders (
  id uuid PRIMARY KEY, "orderCode" bigint NOT NULL UNIQUE CHECK ("orderCode" BETWEEN 1 AND 9007199254740991),
  "userId" uuid NOT NULL, quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  "unitPrice" bigint NOT NULL CHECK ("unitPrice" BETWEEN 1 AND 9007199254740991),
  "totalAmount" bigint NOT NULL CHECK ("totalAmount" BETWEEN 1 AND 9007199254740991),
  status text NOT NULL CHECK (status IN ('PENDING_PAYMENT','PAID','CANCELLED','EXPIRED')),
  "checkoutUrl" text, "paymentLinkId" text, "expiresAt" timestamptz NOT NULL, "paidAt" timestamptz,
  "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL,
  CHECK ("totalAmount"::numeric = quantity * "unitPrice"::numeric)
);
CREATE TABLE v7_audit_logs (
  id text COLLATE "C" PRIMARY KEY, "actorId" text NOT NULL,
  "actorType" text NOT NULL CHECK ("actorType" IN ('HUMAN','MACHINE')),
  action text NOT NULL, "targetId" text, metadata jsonb NOT NULL, "createdAt" timestamptz NOT NULL
);
CREATE TABLE v7_agent_commands (
  id uuid PRIMARY KEY, "agentId" uuid NOT NULL,
  command text NOT NULL CHECK (command IN ('FORCE_AGGREGATE','FORCE_TRAIN','FORCE_TRAIN_IGNORE_CKPT')),
  status text NOT NULL CHECK (status IN ('PENDING','COMPLETED','FAILED')),
  "expiresAt" timestamptz NOT NULL
);
CREATE TABLE v7_node_submissions (
  id text COLLATE "C" PRIMARY KEY, "agentId" uuid, "nodeId" uuid,
  "speedRatio" double precision CHECK ("speedRatio" BETWEEN 0 AND 1.5),
  confidence double precision CHECK (confidence BETWEEN 0 AND 1),
  "timestamp" timestamptz, "rawTimestamp" timestamptz, "generatedAt" timestamptz,
  "modelVersion" text, "freeFlowVersion" bigint CHECK ("freeFlowVersion" BETWEEN 1 AND 9007199254740991),
  "horizonMinutes" double precision, "createdAt" timestamptz,
  "predictedSpeed" double precision, "migrationIssue" text
);
CREATE TABLE v7_node_observations (
  id text COLLATE "C" PRIMARY KEY, "agentId" uuid NOT NULL, "nodeId" uuid NOT NULL,
  "observedSpeed" double precision NOT NULL CHECK ("observedSpeed" >= 0 AND "observedSpeed" < 'Infinity'),
  "bucketStart" timestamptz NOT NULL, "validUntil" timestamptz NOT NULL,
  UNIQUE ("nodeId","bucketStart","agentId"),
  CHECK ("validUntil" = "bucketStart" + interval '15 minutes')
);
CREATE TABLE v7_fl_servers (
  id uuid PRIMARY KEY, "schemaVersion" text, name text NOT NULL, "grpcAddr" text,
  "accessPolicy" text CHECK ("accessPolicy" IN ('ACCEPT_ALL','WHITELIST')),
  "updatedAt" timestamptz, "apiKeyHash" text NOT NULL,
  training_enabled boolean NOT NULL,
  "admissionMode" text CHECK ("admissionMode" IN ('ACCEPT_ALL','MANUAL')),
  "configVersion" bigint NOT NULL, "appliedConfigVersion" bigint NOT NULL,
  "lastHeartbeat" timestamptz, "currentRoundStatus" text, "currentRoundId" text,
  "currentModelVersion" text, "validClientsCount" bigint NOT NULL,
  "min_clients" bigint NOT NULL, "max_clients" bigint NOT NULL,
  "round_timeout_sec" bigint NOT NULL, "schedule_cron" text NOT NULL, "schedule_timezone" text NOT NULL,
  mu double precision NOT NULL, "learning_rate" double precision NOT NULL,
  "local_epochs" bigint NOT NULL, "batch_size" bigint NOT NULL,
  "quality_mode" text NOT NULL CHECK ("quality_mode" IN ('ABSOLUTE','RATIO','BOTH','DISABLED')),
  "max_loss_abs" double precision, "max_loss_ratio" double precision,
  CHECK ("min_clients" > 0 AND "max_clients" >= "min_clients")
);
CREATE TABLE v7_fl_round_history (
  id text COLLATE "C" PRIMARY KEY, "serverId" uuid NOT NULL, "timestamp" timestamptz NOT NULL,
  "roundId" text, "roundStatus" text NOT NULL, "appliedConfigVersion" bigint NOT NULL,
  "validClientsCount" bigint NOT NULL, "modelVersion" text NOT NULL
);
CREATE TABLE v7_fl_config_audit_logs (
  id text COLLATE "C" PRIMARY KEY, "serverId" uuid NOT NULL, "changedBy" uuid NOT NULL,
  "timestamp" timestamptz NOT NULL, "oldValues" jsonb NOT NULL, "newValues" jsonb NOT NULL
);
-- client is retained only as a topology import queue containing a historical payload.
CREATE TABLE v7_client (id uuid PRIMARY KEY, resolution integer, paths jsonb, nodes jsonb);
CREATE TABLE agent_nodes (
  "agentId" uuid NOT NULL, "nodeId" uuid NOT NULL,
  position integer NOT NULL CHECK (position > 0), "lastSubmission" timestamptz, "monitoringSince" timestamptz,
  "draftCells" text[], "draftFreeFlowSpeed" double precision,
  PRIMARY KEY ("agentId","nodeId"), UNIQUE ("agentId",position)
);
CREATE TABLE node_h3_cells (
  "nodeId" uuid NOT NULL, position integer NOT NULL CHECK (position > 0),
  cell text COLLATE "C" NOT NULL, PRIMARY KEY ("nodeId",position)
);
CREATE TABLE agent_node_aliases (
  "agentId" uuid NOT NULL, position integer NOT NULL CHECK (position > 0), id text NOT NULL,
  "nodeId" uuid NOT NULL, name text NOT NULL, matched boolean, coordinates double precision[][],
  PRIMARY KEY ("agentId",position)
);
CREATE TABLE agent_connections (
  "agentId" uuid NOT NULL, position integer NOT NULL CHECK (position > 0),
  source uuid NOT NULL, target uuid NOT NULL, PRIMARY KEY ("agentId",position), CHECK (source <> target)
);
CREATE TABLE fl_server_agent_access (
  "serverId" uuid NOT NULL, kind text NOT NULL CHECK (kind IN ('whitelist','grant')),
  "agentId" uuid NOT NULL, position integer NOT NULL CHECK (position > 0),
  PRIMARY KEY ("serverId",kind,"agentId"), UNIQUE ("serverId",kind,position)
);
CREATE TABLE agent_local_training (
  "agentId" uuid NOT NULL, "trainedAt" timestamptz NOT NULL,
  "baseModelVersion" text NOT NULL, status text NOT NULL CHECK (status IN ('completed','skipped')),
  epochs bigint NOT NULL CHECK (epochs >= 0), "samplesCount" bigint NOT NULL CHECK ("samplesCount" >= 0),
  "trainLoss" double precision, "valLoss" double precision, mae double precision, rmse double precision,
  PRIMARY KEY ("agentId","trainedAt")
);
