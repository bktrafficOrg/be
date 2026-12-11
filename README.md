# BKTraffic Control Plane

BKTraffic’s control plane manages user accounts, edge agent credentials, and the shared H3 road graph.

## Architecture

The API manages human accounts, agent access, subscriptions, road coverage and ingestion of speed predictions. Agents run prediction and training workloads. [Application module](src/app.module.ts) · [Control plane module](src/control-plane/control-plane.module.ts)

```mermaid
flowchart LR
  Human["Admin or user"] -->|"Bearer JWT"| API["NestJS / Express"]
  Agent["Edge agent"] -->|"API key"| API
  API --> Identity["Identity and subscriptions"]
  API --> Topology["Agent lifecycle, topology and submissions"]
  Identity --> Postgres[("PostgreSQL")]
  Topology --> Postgres
  API --> Redis[("Redis rate limiting and H3 cache")]
  Identity -->|"After subscription commit"| Email["SMTP notifications"]
  Identity -->|"OpenID Connect"| Google["Google"]
```

| Module | Responsibility |
| --- | --- |
| [Identity](src/control-plane/identity/) | Password and Google sign-in, session rotation and revocation, human roles and account status. |
| [Subscriptions](src/control-plane/subscriptions/) | Free enrollment, self-service Plus checkout, cancellation, history and quota updates. |
| [Agents](src/control-plane/agents/) | Provisioning, API-key authentication, quota checks and suspension-driven revocation. |
| [Federated learning](src/control-plane/fl/) | Versioned configuration, FL server credentials, heartbeat, round history and Edge Agent training access. |
| [Topology](src/topology/) | H3 path coverage, overlap matching, node reuse and orphan-node cleanup. |
| [Submissions](src/control-plane/submissions/) | Prediction validation, node authorization and atomic batch writes. |
| [Audit](src/control-plane/audit/), [rate limiting](src/control-plane/rate-limit/) and [notifications](src/control-plane/notifications/) | Transactional audit records, shared Redis budgets and background emails. |

PostgreSQL is authoritative. `users.maxAgentsAllowed` is the quota used at provisioning, and an approval or cancellation updates it alongside the subscription history. `agents.managedNodes` links agents to road nodes. `refresh_sessions` is checked for expiry on each human request and pruned periodically. `node_submissions` and `audit_logs` hold predictions and mutation history. Redis can be rebuilt from runtime activity, and an H3 cache miss falls back to calculation. An unavailable rate limiter returns `503` on protected routes.

Graph mutations use a shared lock row so topology changes, provisioning, suspension and subscription changes have a consistent write order. A prediction write checks and locks its own agent row inside the batch transaction. Both paths append audit records inside their PostgreSQL transaction. Subscription emails run after commit. [Graph transaction](src/topology/storage/registration.repository.ts) · [Prediction transaction](src/control-plane/submissions/submission.service.ts)

### Architecture review

These findings are based on the current source and describe behavior to account for before a shared deployment.

| Priority | Finding | Follow-up |
| --- | --- | --- |
| High | Revocation leaves road nodes in the graph. If every path from a replacement agent is fully covered by a matching node, registration returns `409` and leaves the replacement without those assignments. [Revocation](src/control-plane/agents/agent.repository.ts) · [Overlap logic](src/topology/topology-planner.ts) | Add an explicit admin-controlled coverage handoff for a revoked agent. |
| High | A provisioning request can commit before the response reaches the client. Retrying can spend another quota slot, and the original key is available only in the lost response. [Provisioning](src/control-plane/agents/agent.service.ts) | Add idempotency to provisioning and an authenticated key-rotation flow for recovery. |
| Medium | The graph lock also covers quota and subscription mutations. Heavy overlap matching keeps that lock while unrelated users wait. [Graph repository](src/topology/storage/registration.repository.ts) · [Subscription service](src/control-plane/subscriptions/subscriptions.service.ts) | Measure transaction retries and time spent holding the lock before splitting it by resource. |
| Medium | Subscription email delivery is in-process. A restart or SMTP failure after a successful commit can leave an admin or applicant without an email. The request remains in PostgreSQL. [Email listener](src/control-plane/notifications/subscription-email.listener.ts) | Use a transactional outbox if guaranteed delivery is required. |
| Medium | Rate limiting uses Express's request IP, and the bootstrap has no trusted-proxy configuration. Behind a reverse proxy, many clients can share its quota. [Bootstrap](src/main.ts) · [Rate limiter](src/control-plane/rate-limit/rate-limit.module.ts) · [Express proxy guide](https://expressjs.com/en/guide/behind-proxies/) | Set trust for known proxy addresses before enforcing per-client budgets behind an ingress. |
| Medium | The HTTP process has no dedicated readiness endpoint. Listening on the port alone does not verify the dependencies needed by machine APIs. [Bootstrap](src/main.ts) | Add a readiness endpoint that checks PostgreSQL and Redis before using orchestrated rollouts. |

## Run locally

Use Node.js 24, npm and Docker Compose.

```bash
npm ci
cp -n .env.example .env
docker compose up -d --wait postgres redis
npm run start:dev
```

The Compose stack supplies local PostgreSQL and Redis on ports 5432 and 6379. PostgreSQL needs an existing database. The API applies the versioned schema on startup using `POSTGRES_URL`. The MongoDB service is available with the legacy profile for data import.

## Import an existing MongoDB database

1. Back up MongoDB. First test the procedure using a restored copy and a fresh PostgreSQL database. Stop every MongoDB writer for the final import and keep the PostgreSQL API stopped until it finishes.
2. If the MongoDB copy still uses the legacy km/h forecast format, run the forecast conversion below on the restored MongoDB replica set first. Use the same H3 resolution, forecast bucket size and JWT secret as the previous deployment.
3. From `bktraffic-service`, set `MONGODB_URI` to the source database and `POSTGRES_URL` to the empty destination database. Run:

   ```bash
   npm run build
   npm run migrate:postgres
   ```

   The command reads MongoDB through a snapshot, copies documents in batches, and compares per-collection counts before committing the PostgreSQL transaction. It preserves IDs, credentials, dates, BSON values and historical records. Active collections have PostgreSQL tables with indexed JSONB data. Additional collections are preserved in `mongo_archive` under their original names. A failure rolls back the imported rows. After validating the source counts, the importer applies the same Free-plan repair to quota-zero accounts as the PostgreSQL startup migration. The command requires an empty destination, so run it before starting the API on that database.
4. If older data still contains pending Free Tier requests or documents in the `client` collection, run `npm run migrate:subscriptions` or `npm run migrate:topology` against PostgreSQL after the import, as applicable. Verify login, existing agent keys and topology, forecasts, subscriptions and the import counts before accepting writes. Keep the MongoDB backup available until the new deployment is verified.

For staging, set `POSTGRES_PASSWORD` and set `POSTGRES_URL` to the same credentials with host `postgres`. The Compose PostgreSQL service uses a separate volume from MongoDB.

## Package and run the control plane

Build the NestJS image from the `bktraffic-service` directory:

```bash
docker build --tag bktraffic-be:latest .
```

To run the image you just built, start Compose from `bktraffic-service`:

```bash
cp -n .env.example .env
docker compose -f ../docker-compose.yml up -d bktraffic-backend
```

To run a published image, set `BKTRAFFIC_BACKEND_IMAGE` to its registry tag, pull it, then start the same service:

```bash
export BKTRAFFIC_BACKEND_IMAGE=registry.example.com/bktraffic-be:1.0
docker compose -f ../docker-compose.yml pull --policy always bktraffic-backend
docker compose -f ../docker-compose.yml up -d bktraffic-backend
```

The image serves the NestJS API. Deploy the React frontend separately. The runtime uses the non-root `node` user on Debian-based Node.js 24. Supply backend secrets at runtime. Set `CARTO_BASEMAP_KEY` in the backend `.env` to enable CARTO tiles. The public `GET /map/config` endpoint returns only the browser key, which is visible in tile requests. The legacy runtime variable `VITE_CARTO_BASEMAP_KEY` is also accepted when `CARTO_BASEMAP_KEY` is empty.

After rotating the key on a deployed host, recreate the backend container from the same image:

```bash
docker compose -f ../docker-compose.yml up -d --force-recreate bktraffic-backend
```

The local Compose service uses development mode for HTTP. The image defaults to `NODE_ENV=production` and uses Secure cookies. For a deployment, provide HTTPS, set a shared `AUTH_JWT_SECRET` for all replicas, and use a replica-set URI whose advertised hosts are reachable from the container.

To run a migration or admin setup inside the image, supply the same runtime connection settings and replace the default command with the relevant entry point:

| Operation | Command inside the container |
| --- | --- |
| Create an operator-managed user | `node dist/control-plane/commands/create-user.js` |
| Import an older topology | `node dist/topology/storage/migrate-client-topology.js` |
| Migrate legacy Free Tier subscriptions | `node dist/control-plane/commands/migrate-subscriptions.js` |
| Backfill heartbeat from existing predictions | `node dist/control-plane/commands/backfill-agent-heartbeat.js` |
| Enroll a legacy agent | `node dist/control-plane/commands/enroll-legacy-agent.js` |

Supply operator credentials only to the one-off command that needs them. Run migrations against the intended database while writes are paused.

## Verify changes

```bash
npm run build
npm run lint
npm test
npm run test:e2e
```

Set `BKTRAFFIC_TEST_POSTGRES_URL` to run transaction tests against PostgreSQL. These tests create and remove isolated schemas. Set `BKTRAFFIC_TEST_MONGODB_URI` as well to exercise the MongoDB-to-PostgreSQL importer. Set `BKTRAFFIC_TEST_REDIS_URL` to test the shared Redis rate limiter and, with PostgreSQL configured, checkout idempotency. The suite mocks Google, SMTP and payOS.

## Accounts and sessions

Set `BKTRAFFIC_BOOTSTRAP_ADMIN_EMAIL` and `BKTRAFFIC_BOOTSTRAP_ADMIN_PASSWORD` in the backend `.env` or runtime environment to provision an active admin before the API starts listening. The password is only used when creating the account. Each startup checks the configured email and fails if it belongs to a regular or suspended account. Leave both variables unset to manage admin accounts manually.

Run `npm run build` followed by `npm run create:user` from a trusted operator environment. Supply `BKTRAFFIC_USER_EMAIL`, `BKTRAFFIC_USER_ROLE` (`ADMIN` or `USER`), and either `BKTRAFFIC_USER_PASSWORD` or `BKTRAFFIC_USER_GOOGLE_SUBJECT` (the account’s Google OpenID Connect `sub`). The command prints the new user UUID. New standard user accounts start with an active Free plan and one agent slot.

New passwords require 6–1,024 characters, including at least one letter and one digit from 0 to 9. Special characters are optional. This applies to signup, operator and admin account creation, password changes and password resets. Existing passwords continue to work.

| Endpoint | Contract |
| --- | --- |
| `GET /auth/providers` | Reports whether Google OAuth is configured so the console can show the Google sign-in button. |
| `POST /auth/login` | Accepts `{ "email": "...", "password": "..." }`. Returns a one-hour JWT as `access_token` and sets a seven-day HttpOnly `refresh_token` cookie. |
| `POST /auth/register` | Public signup with `{"email":"…","password":"…"}`. Returns `201` with a `USER` profile and one agent slot on the active Free plan. Duplicate email returns `409`. Sign in through `POST /auth/login` after signup. |
| `GET /auth/google` | Redirects to Google. Enable the route by configuring the three `GOOGLE_*` values and registering the exact callback URI. |
| `GET /auth/google/callback` | Exchanges the authorization code using PKCE and verifies OAuth state, nonce, and the Google ID token. Signs in the account linked to the verified Google subject. Creates an active user with the Free plan and one agent slot on the first sign-in for an unused verified email. An email already registered to another identity returns `409`. |
| `POST /auth/refresh` | Send the refresh cookie and `x-bktraffic-csrf: 1`. Rotates the cookie within the original seven-day session and returns a new access token. |
| `POST /auth/logout` | Send the refresh cookie and `x-bktraffic-csrf: 1`. Revokes the current session, invalidates all access tokens issued for that session, and clears the cookie. Other sessions for the same account stay signed in. |
| `GET /users?after=<cursor>` | Admin only. Lists up to 50 user accounts and returns `nextCursor` when another page is available. |
| `POST /users` | Admin only. Creates a user with an active Free plan and one agent slot from `{"email":"…","password":"…"}`. |
| `GET /users/me` | Returns the signed-in user’s ID, email, display name, role, status, agent quota and `hasLocalPassword`. |
| `PATCH /users/me` | Updates the display name. Send `{"displayName":"Edge operator"}`. The email remains the sign-in identity. |
| `POST /auth/password/change` | Send a bearer token and `{"currentPassword":"…","newPassword":"…"}`. Returns `204` and ends all human sessions for the account. |
| `POST /auth/password/forgot` | Send `{"email":"…"}`. With SMTP configured, returns `202` for any valid email and sends a six-digit reset code to eligible accounts. Resend is available after 60 seconds while attempts remain. |
| `POST /auth/password/reset` | Send `{"email":"…","code":"012345","newPassword":"…"}`. Keep the code as a string to retain leading zeros. Returns `204` and ends all human sessions. The reset window lasts 15 minutes with five attempts per account. Resending replaces the code and preserves the original window and attempt limit. Password changes and resets apply to accounts with a local password. |
| `DELETE /users/me` | A user deletes their own account. Returns `204`. |
| `DELETE /users/:userId` | An admin deletes a user account, including a suspended account. Returns `204`. |
| `PUT /users/:userId/status` | Admin bearer token required. Updates a user's status. Suspension invalidates their human tokens and revokes their agents in the same transaction. Reactivation allows a fresh sign-in. |

The standard API role is `USER`. Existing databases can still be read during rollout. After replacing older backend instances, run `npm run migrate:user-roles` to update stored role values. Existing sessions and API keys remain usable.

For browser Google sign-in, start at `GET /auth/google?console=1`. The callback sets the refresh cookie and redirects to the same-origin map at `/`. The homepage calls `POST /auth/refresh` to restore the session. The user opens Console from the homepage. Serve the frontend and proxy the API on the same origin.

Use `Authorization: Bearer <access_token>` for human API requests. Access tokens issued before session-bound logout require a refresh to acquire a session ID.

Account deletion removes the user and their refresh sessions and agents in one transaction. Nodes referenced by another agent stay in the graph. Active plans and pending requests are marked `CANCELLED`. Historical subscription, audit and submission records are retained. A pending Plus checkout must be reconciled before the account can be deleted.

## Subscriptions

New user accounts receive Free during account creation. A welcome email is attempted once after the transaction commits when SMTP is configured. Set `WELCOME_DASHBOARD_URL` to the public dashboard URL when it differs from `/console` on the Google OAuth origin. Without either setting, the link defaults to `http://localhost:3000/console`.

| Plan | Public agent quota | Duration |
| --- | ---: | --- |
| Free (`FREE`) | 1 | Until upgraded |
| Plus (`PLUS`) | 10 | Until cancelled or the stored expiration is reached |

| Endpoint | Contract |
| --- | --- |
| `GET /users/subscription-plans` | Lists the available plans, quotas and whether payOS checkout applies. |
| `POST /users/me/subscriptions` | Requests a plan with `{"plan":"FREE"}` or `{"plan":"PLUS"}`. Returns `202`, the subscription ID, and the account's current quota. Plus starts in `AWAITING_PAYMENT`. A legacy Free enrollment request starts in `PENDING`. If Free is already active, a Free request returns the existing subscription as `ACTIVE`. One request can be pending at a time. |
| `GET /users/me/subscriptions/current` | Returns the active and pending plans and current quota independently of history pagination. |
| `GET /users/me/subscriptions` | Returns the caller's subscription history, including pending, active, cancelled, expired and replaced records. Pass `nextCursor` as `before` for the next page. |
| `DELETE /users/me/subscriptions/:subscriptionId` | Cancels the caller's pending request or active Plus plan. Cancelling a pending request preserves the active plan. Cancelling Plus returns the new active Free subscription and a quota of one. |
| `GET /users/subscription-requests` | Admin only. Lists pending Free requests from active accounts. Pass `nextCursor` as `after` for the next page. |
| `POST /users/subscription-requests/:subscriptionId/approve` | Admin only. Activates a pending Free request. |
| `POST /users/subscription-requests/:subscriptionId/reject` | Admin only. Marks a pending Free request `REJECTED`. |
| `POST /users/me/subscriptions/:subscriptionId/checkout` | The requester opens or resumes checkout for a Plus subscription awaiting payment. Returns the order code, amount, payment status and checkout URL while payable. |
| `POST /users/me/subscriptions/:subscriptionId/payment/sync` | The requester or admin refreshes the payment status directly from payOS. |
| `POST /payments/payos/webhook` | payOS notification. BKTraffic validates the checksum signature and checks the payment link status and amount with payOS before granting quota. |

Confirmed Plus payment activates the new plan, marks the previous plan `SUPERSEDED`, and sets the public agent quota to ten in one PostgreSQL transaction. Cancelling Plus marks it `CANCELLED`. The backend checks for paid plans past their stored expiration at startup and every 30 seconds and marks them `EXPIRED`. Cancelling or expiring Plus activates Free in the same PostgreSQL transaction. When quota drops, the oldest non-revoked agents keep eligibility for Public mode. Agents beyond the quota switch to Private, lose FL grants and whitelist entries, and can keep running locally. Creating a Public agent or switching an agent to Public requires an available public slot.

### Plus checkout

Plus costs **2,000 VND once**. Set all five `PAYOS_*` variables in the runtime environment and register the server’s HTTPS `/payments/payos/webhook` URL in the payOS dashboard. Configure the return and cancel URLs to point to the frontend.

Call checkout as soon as the Plus request is created and open its `checkoutUrl`. Checkout links expire after 15 minutes. After the browser returns, use payment sync to recover from a delayed webhook. Both settlement paths verify the payOS order and the full 2,000 VND payment before granting quota. Cancelling a request awaiting payment preserves the active plan. The backend closes any unpaid payOS link and retries failed closures in the background.

Checkout accepts an optional `Idempotency-Key` scoped to the authenticated user and subscription. Concurrent checkout calls return HTTP 409 while a request is in progress, including calls with different keys. Each retry verifies the current order with payOS. When payOS reports a saved link missing, checkout reserves a fresh order code and creates a replacement. Following an ambiguous link creation failure, checkout retries the same reserved order code while it remains valid.

See the [payOS API](https://payos.vn/docs/api/) and [webhook signing documentation](https://payos.vn/docs/tich-hop-webhook/kiem-tra-du-lieu-voi-signature/).

The Free Tier routes `POST /users/me/enroll-free-tier`, `GET /users/free-tier-requests` and `POST /users/:userId/approve-free-tier` are also supported. A Free enrollment request returns the existing plan when Free is already active.

Free enrollment request emails go to active admins. Activation emails go to users after Free enrollment is approved or Plus payment is confirmed. Both notifications and password reset messages include HTML and plain-text versions. Configure `SMTP_URL` and `SMTP_FROM` to turn on delivery. Emails run in the background and pending requests are available in the admin API.

PostgreSQL schema migration 3 runs on backend startup. It activates Free for accounts with quota zero, marks all prior subscriptions for those accounts `CANCELLED`, and moves excess agents to Private. Run the new backend against the deployment database after stopping older instances that can still set quota to zero. Schema migration 4 moves existing pending Plus requests to `AWAITING_PAYMENT` and enforces one open request per user across both states. The older `migrate:subscriptions` command can identify Free Tier accounts with a legacy quota of five from the approval audit log.

## Federated learning control plane

NestJS stores the desired configuration for each FL server. The Python process polls for changes and reports the version it has applied. Training and model aggregation run on the FL server. Updated configurations and their audit records commit in one PostgreSQL transaction.

Admin routes use `Authorization: Bearer <human JWT>` and require the `ADMIN` role.

| Route | Contract |
| --- | --- |
| `GET /admin/fl-servers` | Lists server IDs, desired and applied configuration versions, round status, model version, valid client count and last heartbeat. Status is `OFFLINE` before the first heartbeat or when the last heartbeat is older than `FL_HEARTBEAT_TIMEOUT_SECONDS` (120 by default). |
| `POST /admin/fl-servers` | Send `{"name":"HCMC"}`. Returns `201` with the server UUID, configuration version 1, `training_enabled: false`, default configuration, and a one-time `apiKey`. Save the key when the response arrives. |
| `GET /admin/fl-servers/:serverId/config` | Returns `serverId`, `configVersion`, `training_enabled`, `round`, `fedprox` and `quality_gate`, with a strong `ETag` header. |
| `PATCH /admin/fl-servers/:serverId/config` | Send the current strong ETag in `If-Match` and the fields to change in JSON. A successful write increments `configVersion` and returns the updated config and ETag. A missing header returns `428`. A stale, weak or wildcard validator returns `412`. |
| `GET /admin/fl-servers/:serverId/history` | Returns `{items,nextCursor}` with up to 50 observations, most recent first. Send `nextCursor` as `before` to get older entries. |
| `GET /admin/fl-servers/:serverId/audit-logs` | Returns `{items,nextCursor}` with `serverId`, `changedBy`, `timestamp`, `oldValues` and `newValues` for each committed configuration update. |
| `PATCH /agents/:agentId/config` | The owner or an administrator sets `flMode` to `PUBLIC` or `PRIVATE`. Creation accepts the same field. The default is `PUBLIC`, and `GET /agents/:agentId/nodes` includes the effective mode. |
| `GET /admin/fl-servers/:serverId/grants` | Returns `{agentIds}` for the server. |
| `POST /admin/fl-servers/:serverId/grants`, `DELETE /admin/fl-servers/:serverId/grants/:agentId` | Add a grant with `{"agentId":"<uuid>"}` or revoke it in `MANUAL` mode. Both return `204`. |

Set `admissionMode` when registering a server or patch it with the current config ETag. `ACCEPT_ALL` is the default and admits any authenticated `PUBLIC` agent while training is enabled. `MANUAL` requires a grant on that server. Earlier global grants from `PUT /admin/fl-agents/:agentId/access` do not determine admission under either policy.

Updates merge supplied `round` and `fedprox` fields with the stored configuration. To replace the quality gate, send `quality_gate.mode` and the thresholds required by it. `ABSOLUTE` requires `max_abs_loss`, `RATIO` requires `max_loss_ratio_vs_baseline`, `BOTH` requires both thresholds, and `DISABLED` requires neither. To change a threshold while keeping the current mode, omit `mode`.

Round schedules use five cron fields and an IANA time zone. APScheduler 3 treats `0` as Monday. The default round opens at 02:00 in `Asia/Ho_Chi_Minh`. [APScheduler cron reference](https://apscheduler.readthedocs.io/en/3.x/modules/triggers/cron.html)

The internal routes use `Authorization: Bearer <FL server apiKey>` with the credential issued for the `serverId` in the URL. The credential is stored as a digest.

| Route under `/internal/fl/servers/:serverId` | Contract |
| --- | --- |
| `GET /config` | Send the last response's `ETag` as `If-None-Match`. A match returns `304` without a body. A new version returns `200` with the full desired config and its ETag. |
| `POST /heartbeat` | Send `appliedConfigVersion`, `roundStatus`, `validClientsCount` and `modelVersion`. Send an optional string `roundId` to identify a specific round. Returns `204`. The backend records the first observation and changes to round ID, round status or model version in history. Heartbeats with the same values refresh current telemetry. |
| `POST /agents/verify` | Send `{"apiKey":"<Edge Agent API key>"}`. An authorized agent receives `200` with `{ "agentId": "<uuid>", "status": "VALID" }`. An invalid key or unavailable agent receives `401`, and a policy denial returns `403` with `code` and `message`. The codes are `FL_SERVER_PAUSED`, `AGENT_PRIVATE_MODE`, and `FL_GRANT_PENDING`. |

The FL controllers and DTOs include Swagger metadata. When generating an OpenAPI document for `FlModule`, register the default human bearer scheme and a second HTTP bearer scheme named `fl-server`.

## Agent workflows

The Console wizard starts with `POST /agents` containing only `name` and optional `description`. The response is `{ agentId, status: "DRAFT" }`. A public draft reserves one public quota slot and can be reopened from the agents list.

- `POST /agents/:agentId/nodes` accepts `{ name, path }` and returns the agent-local alias, the resolved graph node ID and whether it matched. `GET /agents/:agentId/nodes` returns node labels and connections. `DELETE /agents/:agentId/nodes/:nodeId` removes a draft node and its incident connections.
- `POST /agents/:agentId/connections` accepts graph node IDs as `{ source, target, twoWay }`. `DELETE /agents/:agentId/connections` removes the specified direction.
- `PUT /agents/:agentId/status` with `{ "status": "WAITING_FOR_DATA" }` activates a non-empty draft and returns the one-time API key, `managedNodes` in registration order, and the saved directional `connections`. `GET /agents/:agentId/status` reports `ONLINE` after the backend receives a fresh prediction batch for an assigned node.
- `DELETE /agents/:agentId` cancels a draft and releases its slot. Nodes that still have a manager are kept. Extensions to shared H3 coverage become visible when the draft is activated.

Existing clients can still provision in one request with `path`, `paths`, or `nodes`. For this form of the API, connection endpoints remain zero-based indexes into the submitted routes.

Download `topology.json` from the deployment step in the Console. The `nodes` object maps zero-based model indexes to server node UUIDs. The two rows of `edge_index` contain the source and target indexes of each directed connection. Configure `SERVER_URL`, `AGENT_ID` and `API_KEY` on the device. When publishing a prediction, look up its local index in `nodes` and send the UUID as `nodeId`.

The public map and the topology builder share `GET /map/search?q=<place>`. This endpoint uses the backend `TOMTOM_API_KEY` and returns the first matched coordinates as `{ "position": { "lat": 21.0285, "lng": 105.8542 } }`, or `{ "position": null }` for an empty result.

1. A user calls `POST /agents` with a bearer token and at least one road path, for example `{"paths":[[[10.771,106.657],[10.7711,106.6571]]]}`. The server writes topology and agent credentials in one transaction. After commit, the `201` response contains `agentId`, `managedNodes` and the one-time `apiKey`. Save the key when this response arrives. An invalid registration or one that adds no coverage consumes no quota. PostgreSQL stores a SHA-256 digest of the server-generated 256-bit random key. Existing Argon2 agent hashes upgrade on the next successful authentication. User passwords still use Argon2.
2. Configure the provisioned key on the device at runtime. If your edge agent reads the `API_KEY` environment variable, export it and pass it to your existing image with `docker run --env API_KEY <edge-agent-image>`.
3. To add routes, an owner calls `POST /agents/:agentId/routes` with a bearer token. An agent with a valid key can also add routes through `POST /topology/register`. The body uses the same route format, like `{"paths":[[[10.771,106.657],[10.7711,106.6571]]]}`. The route also accepts a single `path` and points with `lat` and `lng` properties. It returns the same `agentId` and all of its `managedNodes`. Invalid input returns `400`, requests beyond the H3 traversal budget return `422`, and requests that create no nodes and add no H3 cells return `409`.
4. The agent reads its assigned nodes with `GET /agents/:agentId/nodes` and `x-api-key`. Each node includes `freeFlowSpeed` in km/h and `freeFlowVersion`. Read these on startup and periodically. This route shares the machine rate limit.
5. The agent sends predictions to `POST /nodes/submissions` with `x-api-key` and `Content-Type: application/json`.

   ```json
   {
     "submissions": [
       {
         "nodeId": "4d923644-1710-4ec8-8330-b185ed92dfe8",
         "speedRatio": 0.65,
         "confidence": 0.89,
         "timestamp": "2026-12-05T10:30:07Z",
         "generatedAt": "2026-12-05T10:25:00Z",
         "modelVersion": "lstm-v1",
         "freeFlowVersion": 1
       }
     ]
   }
   ```

   Submit 1–100 rows with a ratio between 0 and 1.5, confidence between 0 and 1, and ISO 8601 timestamps with an offset or `Z`. Use the same `generatedAt` for one inference run. NestJS rounds the target `timestamp` to the nearest `FORECAST_TIME_BUCKET_MS` boundary, stores the original in `rawTimestamp` and computes `horizonMinutes` from the rounded target. The sample lands at 10:30 UTC with a five-minute horizon. `generatedAt` must be at or before the original target, strictly before the rounded target, and within the configured clock skew.

   Success returns `201` with `submissionIds` in input order and a `duplicates` count. Retrying the same `(agentId, nodeId, timestamp, generatedAt)` returns the existing ID and refreshes heartbeat. Two rows for the same node and normalized target within a single batch return `400` with one-based row numbers. An invalid key returns `401`, and a node outside the agent’s scope returns `403` for the entire batch. The two submission routes with a node ID in the URL require every row to match that ID. During transition, `predictedSpeed` can replace `speedRatio` if the request includes all other metadata and the node’s current free-flow version.

The authorization guards use one indexed PostgreSQL lookup for the key digest, agent status, and assigned nodes. The write transaction checks assignment on the agent again so that revocation or deletion cannot race with the insert. The 2 ms budget concerns the authentication and authorization guards with a warm PostgreSQL connection. Redis rate limiting and the database write are separate from that budget. The first authentication with an existing Argon2 agent hash includes verification and upgrade.

The control plane records predictions for downstream consumption. The old Base64 submission format has been retired. The importer preserves existing binary records. Agents generate predictions, and training and aggregation run outside this service.

The machine routes share a limit of 10 requests per minute per source IP across server instances. Authentication routes have a separate limit of 10 requests per minute per IP. Both use Redis and return `503` if the rate limiter is unavailable.

When a path meets the overlap threshold, the server keeps the matching node ID and appends that path’s missing H3 cells once. All agents that share that node see the expanded coverage. A path below the threshold creates a node with its full coverage. Updates to coverage and agent assignments commit together.

`GET /topology/agents/:agentId` returns the current H3 coverage of each managed node along with the coordinates of its original path, when available. `DELETE /topology/agents/:agentId` removes the agent, then deletes any nodes that lost their last manager. These endpoints require the owning user’s or an admin’s bearer token.

### Road metadata and map forecasts

Owners and admins can send `PATCH /agents/:agentId/nodes/:nodeId` with any of `freeFlowSpeed`, `speedLimit`, `roadClass` and `lengthM`. The route checks the node belongs to the specified agent. A change to free-flow speed increments the node's version for every agent sharing it. Setting the same speed clears the review flag without incrementing the version.

`GET /map/forecast` accepts a timestamp and optional comma-separated `nodeIds`. It returns one row per selected road node, including geometry and `level: "no_data"` for nodes without a valid prediction. It uses the latest run per agent, filters out mismatched free-flow versions, then combines fresh votes by recency-weighted mean for two agents or median for three or more. If every compatible vote is stale, the latest one is returned with `stale: true`. `speedKmh` is null until a free-flow speed is available. The response includes the configured ratio thresholds for the map legend.

Agents in PUBLIC mode submit measured 15-minute averages to `POST /nodes/observations` using their API key. Each row contains `nodeId`, `observedSpeed` in km/h, `bucketStart`, and `validUntil`. PostgreSQL stores one row per agent, node, and bucket and expires it 24 hours after the bucket ends.

`GET /map/now` returns observed speeds and accepts the same optional `nodeIds` filter. For each road, it uses the current bucket or marks the immediately preceding bucket with `stale: true`. The response reports each road’s actual observation window.

### Upgrading existing forecasts

If an older MongoDB backup still has legacy km/h forecast records, run `npm run migrate:forecasts` on a restored replica set before importing it into PostgreSQL. The command uses the same `FORECAST_TIME_BUCKET_MS` as the API. It fills missing free-flow speeds with `FORECAST_DEFAULT_FREE_FLOW_SPEED` and marks them for review. It converts legacy km/h records using the node’s free-flow speed, preserves the original timestamp and uses the original receipt time as `generatedAt`.

The migration sets `migrationIssue` on records with missing metadata or an invalid horizon. Those records are excluded from forecasts. Rows with a receipt timestamp expire under the retention policy. For rows with an identical normalized unique key, it keeps the greatest `_id`. Distinct issuance times are retained and the map selects the newest. The migration can be rerun. It creates the unique index after normalization and replaces the old timestamp-only index with the compound query index. The API creates the TTL index on startup. For a disposable test database, clearing `node_submissions` before the upgrade is an alternative to converting its history.

The PostgreSQL cleanup task uses `FORECAST_RETENTION_SECONDS` from the API configuration.

### Managing an existing agent

All routes below use the human bearer token. Agent machines continue to use `x-api-key` for topology registration and submissions.

| Endpoint | Who can call it | Effect |
| --- | --- | --- |
| `GET /agents?after=<cursor>` | User or admin | Returns up to 50 agent summaries and a `nextCursor`. Users see only their own agents. |
| `GET /agents/stats` | User or admin | Returns total and enabled agents, public quota usage and distinct managed node count over the caller’s scope. Users also receive their quota limit. |
| `GET /admin/stats/users` | Admin | Returns the number of user accounts, including suspended users, and separate counts for active accounts with an active FREE or PLUS subscription. |
| `GET /admin/stats/topology` | Admin | Returns system-wide total agents, enabled agents with routes, node documents and agent counts by heartbeat health. |
| `GET /agents/health` | User | Counts owned agents by heartbeat status for the dashboard. |
| `GET /agents/:agentId` | Owner or admin | Returns status, owner ID and node count for one agent. |
| `PUT /agents/:agentId/status` | Owner or admin | Send `{"enabled":false}` to pause or `{"enabled":true}` to resume a paused agent. |
| `POST /agents/:agentId/rotate-key` | Owner or admin | Returns `{agentId, apiKey}` once. The previous key stops working after commit. Set the new runtime `API_KEY` on the device. |
| `PUT /topology/agents/:agentId/nodes/:nodeId` | Admin | Assigns an existing node to the agent. Repeating the assignment is safe. |
| `DELETE /topology/agents/:agentId/nodes/:nodeId` | Owner or admin | Removes the node from the agent. PostgreSQL deletes the node if it has no remaining references. |
| `PUT /topology/agents/:agentId/nodes` | Owner or admin | Replaces the set of node IDs with `{"nodeIds":[...]}` (up to 1,000 IDs). Owners can keep or remove existing assignments. Admins can also add existing nodes. |
| `POST /topology/agents/:agentId/nodes/:nodeId/transfer` | Admin | Moves an assignment to another active agent in one transaction. Send `{"toAgentId":"<uuid>"}`. |

A paused agent keeps its key, assigned nodes and quota slot. A revoked agent cannot be resumed. Operational health is reported separately from the lifecycle status.

### Submission heartbeat

A successful prediction batch advances server-side timestamps for its unique `(agentId, nodeId)` pairs in the same transaction as the prediction and audit writes. The client’s prediction timestamp has no effect on heartbeat. Agent summary responses include `health.status` and `health.lastSubmissionAt`. `GET /agents/:agentId` also includes `health.nodes` with a signal status and last receipt date for each assigned node.

With `AGENT_TIMEOUT_MINUTES=5` (default), recent receipts from all nodes mean `HEALTHY`. Some recent nodes alongside stale nodes mean `DEGRADED`, and no recent receipts after the initial grace period means `DISCONNECTED`. A new or resumed agent has up to one interval to send its first batch (`WAITING`). Agents with no assigned routes are `UNCONFIGURED`. Paused and revoked agents are `INACTIVE`. The console polls the visible agent view every 30 seconds. These states measure data delivery. Check API and rate-limiter responses when investigating missing signals.

For agents created before this release, stop topology changes and run `npm run migrate:agent-heartbeat` after building the backend. It loads the latest server-side `createdAt` from earlier submissions, ignores assignments that no longer exist and removes obsolete keys from agents without routes. The command can be rerun. Existing agents with routes keep their keys. Owners of older agents with no routes can submit a path to `POST /agents/:agentId/routes` to receive a replacement key after commit. Removing an agent's last node invalidates its key.

Node mutations return the source agent’s updated `{agentId, managedNodes}`. A transfer retains the node ID and any third-party assignments. Submissions are authorized against the current assignments and key when the server writes the batch.

Node matching queries PostgreSQL once per transaction attempt. It compares the distinct cells in each input path with candidate nodes in memory, then stores new nodes and adds their IDs and reused IDs to the existing agent’s references. Keep the H3 resolution identical on all instances sharing the graph.

Successful API mutations append audit entries in the same PostgreSQL transaction as their state changes. Entries record actor, action, target, and selected metadata. The audit records are in the `audit_logs` table.

### Upgrading an existing graph

Pause topology writes and run `npm run build` followed by `npm run migrate:topology`. The migration imports any legacy `client` documents and marks older agents without machine credentials as revoked. It keeps their UUIDs and topology references. Use the existing H3 resolution and rerun an interrupted migration before reopening the API.

To restore a legacy agent’s access, run `npm run --silent enroll:legacy-agent` from a trusted operator environment with `BKTRAFFIC_ADMIN_ID`, `BKTRAFFIC_OWNER_ID`, and `BKTRAFFIC_AGENT_ID`. The owner must be an active user with available quota. This issues a one-time key and keeps the legacy agent’s node references. Treat the command’s JSON output as a credential.

### Environment variables

Set these in the project-root `.env` or in the runtime environment. Missing values use the defaults in `.env.example`. Invalid values prevent startup.

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port |
| `AUTH_JWT_SECRET` | JWT signing secret of at least 32 characters. Required in production. Local development generates a per-process secret when omitted. |
| `AUTH_SECURE_COOKIES` | Enables Secure cookies. Required in production. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | OAuth client settings. Supply all three to enable Google sign-in. |
| `SMTP_URL`, `SMTP_FROM` | SMTP connection URL and sender for subscription and password reset emails. Set both to enable delivery. |
| `PAYOS_CLIENT_ID`, `PAYOS_API_KEY`, `PAYOS_CHECKSUM_KEY` | Credentials for the payOS payment channel. Set them only in the runtime environment. |
| `PAYOS_RETURN_URL`, `PAYOS_CANCEL_URL` | HTTPS frontend URLs used by payOS to redirect after checkout. |
| `FORECAST_TIME_BUCKET_MS` | Nearest target time bucket, 300000 ms. |
| `FORECAST_MAX_CLOCK_SKEW_SECONDS` | Future inference time tolerance, 30 seconds. |
| `FORECAST_RETENTION_SECONDS` | Prediction retention, 604800 seconds. |
| `FORECAST_STALE_MINUTES` | Age after which a vote is stale, 30 minutes. |
| `FORECAST_DISPUTE_SPREAD` | Ratio spread above which votes are disputed, 0.35. |
| `FORECAST_DEFAULT_FREE_FLOW_SPEED` | Migration default, 40 km/h. |
| `FORECAST_FREE_FLOW_RATIO`, `FORECAST_SLOW_RATIO`, `FORECAST_CONGESTED_RATIO` | Lower thresholds, 0.75, 0.5 and 0.3. |
| `AGENT_TIMEOUT_MINUTES` | Maximum age of an accepted node submission for heartbeat. Defaults to 5 minutes. |
| `FL_HEARTBEAT_TIMEOUT_SECONDS` | Maximum age of an FL server heartbeat for online status. Defaults to 120 seconds. |
| `H3RESOLUTION` | H3 resolution from 0 to 15 |
| `TOPOLOGY_OVERLAP_THRESHOLD` | Minimum overlap for node reuse, greater than 0 and at most 1 |
| `TOPOLOGY_MAX_POINTS` | Maximum coordinate points per request |
| `TOPOLOGY_MAX_TRAVERSED_CELLS` | Maximum H3 steps per request, counting repeated visits |
| `POSTGRES_URL` | PostgreSQL connection URI including database name. Required in production. |
| `POSTGRES_TIMEOUT_MS` | PostgreSQL connection timeout in milliseconds |
| `MONGODB_URI` | Source MongoDB connection URI including database name, used by the import and legacy forecast commands |
| `MONGODB_TIMEOUT_MS` | MongoDB server selection timeout in milliseconds |
| `REDIS_URL` | Redis connection URL for rate limiting and H3 coverage caching |
| `REDIS_CACHE_TTL_SECONDS` | H3 coverage cache TTL in seconds |
| `REDIS_TIMEOUT_MS` | Redis connection and command timeout in milliseconds |

## Observability

The app writes logs through NestJS. Subscription emails report delivery failures in the application logs. PostgreSQL holds transaction-backed mutation audit records. For optional production telemetry, follow the [NestJS Observe SDK setup](https://docs.nestjs.com/observability/sdk).

