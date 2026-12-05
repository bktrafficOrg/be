# BKTraffic Control Plane

BKTraffic’s control plane manages collaborator accounts, edge agent credentials, and the shared H3 road graph.

## Architecture

The API manages human accounts, agent access, subscriptions, road coverage and ingestion of speed predictions. Agents run prediction and training workloads. [Application module](src/app.module.ts) · [Control plane module](src/control-plane/control-plane.module.ts)

```mermaid
flowchart LR
  Human["Admin or collaborator"] -->|"Bearer JWT"| API["NestJS / Express"]
  Agent["Edge agent"] -->|"API key"| API
  API --> Identity["Identity and subscriptions"]
  API --> Topology["Agent lifecycle, topology and submissions"]
  Identity --> Mongo[("MongoDB replica set")]
  Topology --> Mongo
  API --> Redis[("Redis rate limiting and H3 cache")]
  Identity -->|"After subscription commit"| Email["SMTP notifications"]
  Identity -->|"OpenID Connect"| Google["Google"]
```

| Module | Responsibility |
| --- | --- |
| [Identity](src/control-plane/identity/) | Password and Google sign-in, session rotation and revocation, human roles and account status. |
| [Subscriptions](src/control-plane/subscriptions/) | Free and Plus requests, admin approval, cancellation, history and quota updates. |
| [Agents](src/control-plane/agents/) | Provisioning, API-key authentication, quota checks and suspension-driven revocation. |
| [Topology](src/topology/) | H3 path coverage, overlap matching, node reuse and orphan-node cleanup. |
| [Submissions](src/control-plane/submissions/) | Prediction validation, node authorization and atomic batch writes. |
| [Audit](src/control-plane/audit/), [rate limiting](src/control-plane/rate-limit/) and [notifications](src/control-plane/notifications/) | Transactional audit records, shared Redis budgets and background emails. |

MongoDB is authoritative. `users.maxAgentsAllowed` is the quota used at provisioning, and an approval or cancellation updates it alongside the subscription history. `agents.managedNodes` links agents to road nodes. `refresh_sessions` uses a TTL index and is checked on each human request. `node_submissions` and `audit_logs` hold predictions and mutation history. Redis can be rebuilt from runtime activity, and an H3 cache miss falls back to calculation. An unavailable rate limiter returns `503` on protected routes.

Graph mutations use a shared lock document so topology changes, provisioning, suspension and subscription changes have a consistent write order. A prediction write checks and locks its own agent document inside the batch transaction. Both paths append audit records inside their MongoDB transaction. Subscription emails run after commit. [Graph transaction](src/topology/storage/mongo-registration.repository.ts) · [Prediction transaction](src/control-plane/submissions/submission.service.ts)

### Architecture review

These findings are based on the current source and describe behavior to account for before a shared deployment.

| Priority | Finding | Follow-up |
| --- | --- | --- |
| High | Revocation leaves road nodes in the graph. If a replacement agent offers only paths that match those nodes, registration returns `409` and leaves the replacement without those assignments. [Revocation](src/control-plane/agents/agent.repository.ts) · [Overlap logic](src/topology/topology.service.ts) | Add an explicit admin-controlled coverage handoff for a revoked agent. |
| High | A provisioning request can commit before the response reaches the client. Retrying can spend another quota slot, and the original key is available only in the lost response. [Provisioning](src/control-plane/agents/agent.service.ts) | Add idempotency to provisioning and an authenticated key-rotation flow for recovery. |
| Medium | Prediction retries currently append new rows, and the prediction schema has no retention index. An interrupted client can create duplicates and storage grows with ingestion. [Submission service](src/control-plane/submissions/submission.service.ts) · [Schema](src/control-plane/submissions/entities/node-submission.entity.ts) | Define batch idempotency and a retention window before sustained ingestion. |
| Medium | The graph lock also covers quota and subscription mutations. Heavy overlap matching keeps that lock while unrelated users wait. [Graph repository](src/topology/storage/mongo-registration.repository.ts) · [Subscription service](src/control-plane/subscriptions/subscriptions.service.ts) | Measure transaction retries and time spent holding the lock before splitting it by resource. |
| Medium | Subscription email delivery is in-process. A restart or SMTP failure after a successful commit can leave an admin or applicant without an email. The request remains in MongoDB. [Email listener](src/control-plane/notifications/subscription-email.listener.ts) | Use a transactional outbox if guaranteed delivery is required. |
| Medium | Rate limiting uses Express's request IP, and the bootstrap has no trusted-proxy configuration. Behind a reverse proxy, many clients can share its quota. [Bootstrap](src/main.ts) · [Rate limiter](src/control-plane/rate-limit/rate-limit.module.ts) · [Express proxy guide](https://expressjs.com/en/guide/behind-proxies/) | Set trust for known proxy addresses before enforcing per-client budgets behind an ingress. |
| Medium | The HTTP process has no dedicated readiness endpoint. Listening on the port alone does not verify the dependencies needed by machine APIs. [Bootstrap](src/main.ts) | Add a readiness endpoint that checks MongoDB and Redis before using orchestrated rollouts. |

## Run locally

Use Node.js 24, npm and Docker Compose.

```bash
npm ci
cp -n .env.example .env
docker compose up -d --wait
npm run start:dev
```

The Compose stack supplies the local MongoDB replica set `rs0` and Redis on ports 27017 and 6379. MongoDB transactions require a replica set or a sharded cluster. MongoDB and Redis in this Compose file are for local development.

## Package and run the control plane

```bash
docker build --tag bktraffic-be:latest .
```

The multi-stage Dockerfile builds with the npm lockfile and runs the compiled app as the non-root `node` user on Debian-based Node.js 24. `.dockerignore` limits the build context to source and build configuration. Supply runtime secrets through environment variables. [Dockerfile](Dockerfile) · [Multi-stage builds](https://docs.docker.com/build/building/multi-stage/)

For a local container connected to the existing Compose stack from this checkout:

```bash
docker compose up -d --wait
export AUTH_JWT_SECRET="$(openssl rand -hex 32)"
docker run --rm --name bktraffic-control-plane \
  --network bktraffic-service_bktraffic_net \
  --publish 127.0.0.1:3000:3000 \
  --env AUTH_JWT_SECRET \
  --env MONGODB_URI='mongodb://mongodb:27017/bktraffic?replicaSet=rs0&directConnection=true' \
  --env REDIS_URL='redis://redis:6379' \
  bktraffic-be:latest
```

Use the actual Compose network name if the project name was overridden. `directConnection=true` is for this single-node local replica set, which advertises a loopback member address. In a deployment, use a replica-set URI whose advertised hosts are reachable from the container and provide HTTPS for human authentication. Set a shared `AUTH_JWT_SECRET` for all replicas. The image defaults to `NODE_ENV=production` and uses Secure cookies.

To run a migration or admin setup inside the image, supply the same runtime connection settings and replace the default command with the relevant entry point:

| Operation | Command inside the container |
| --- | --- |
| Create an operator-managed user | `node dist/control-plane/commands/create-user.js` |
| Import an older topology | `node dist/topology/storage/migrate-client-topology.js` |
| Migrate legacy Free Tier subscriptions | `node dist/control-plane/commands/migrate-subscriptions.js` |
| Enroll a legacy agent | `node dist/control-plane/commands/enroll-legacy-agent.js` |

Supply operator credentials only to the one-off command that needs them. Run migrations against the intended database while writes are paused.

## Verify changes

```bash
npm run build
npm run lint
npm test
npm run test:e2e
```

Set `BKTRAFFIC_TEST_MONGODB_URI` to a test replica-set URI to run transaction tests. These tests create and remove temporary databases. Set `BKTRAFFIC_TEST_REDIS_URL` to test the shared Redis rate limiter. The suite mocks Google, SMTP and payOS.

## Accounts and sessions

Run `npm run build` followed by `npm run create:user` from a trusted operator environment. Supply `BKTRAFFIC_USER_EMAIL`, `BKTRAFFIC_USER_ROLE` (`ADMIN` or `COLLABORATOR`), and either `BKTRAFFIC_USER_PASSWORD` (at least 12 characters) or `BKTRAFFIC_USER_GOOGLE_SUBJECT` (the account’s Google OpenID Connect `sub`). The command prints the new user UUID. New accounts start with an agent quota of zero.

| Endpoint | Contract |
| --- | --- |
| `POST /auth/login` | Accepts `{ "email": "...", "password": "..." }`. Returns a one-hour JWT as `access_token` and sets a seven-day HttpOnly `refresh_token` cookie. |
| `GET /auth/google` | Redirects to Google. Enable the route by configuring the three `GOOGLE_*` values and registering the exact callback URI. |
| `GET /auth/google/callback` | Exchanges the authorization code using PKCE and verifies OAuth state, nonce, and the Google ID token. Signs in the account linked to the verified Google subject. Creates an active collaborator with quota zero on the first sign-in for an unused verified email. An email already registered to another identity returns `409`. |
| `POST /auth/refresh` | Send the refresh cookie and `x-bktraffic-csrf: 1`. Rotates the cookie within the original seven-day session and returns a new access token. |
| `POST /auth/logout` | Send the refresh cookie and `x-bktraffic-csrf: 1`. Revokes the current session, invalidates all access tokens issued for that session, and clears the cookie. Other sessions for the same account stay signed in. |
| `GET /users/me` | Returns the signed-in user’s ID, email, display name, role, status and agent quota. |
| `PATCH /users/me` | Updates the display name. Send `{"displayName":"Edge operator"}`. The email remains the sign-in identity. |
| `POST /auth/password/change` | Send a bearer token and `{"currentPassword":"…","newPassword":"…"}`. Returns `204` and ends all human sessions for the account. |
| `POST /auth/password/forgot` | Send `{"email":"…"}`. With SMTP configured, returns `202` for any valid email and sends a reset code to eligible accounts. |
| `POST /auth/password/reset` | Send `{"code":"…","newPassword":"…"}`. Returns `204` and ends all human sessions. Codes expire after 15 minutes and can be used once. Password changes and resets apply to accounts with a local password. New passwords need at least 12 characters. |
| `DELETE /users/me` | A collaborator deletes their own account. Returns `204`. |
| `DELETE /users/:userId` | An admin deletes a collaborator account, including a suspended account. Returns `204`. |
| `PUT /users/:userId/status` | Admin bearer token required. Updates a collaborator's status. Suspension invalidates their human tokens and revokes their agents in the same transaction. Reactivation allows a fresh sign-in. |

Use `Authorization: Bearer <access_token>` for human API requests. Access tokens issued before session-bound logout require a refresh to acquire a session ID.

Account deletion removes the collaborator and their refresh sessions and agents in one transaction. Nodes referenced by another agent stay in the graph. Active plans and pending requests are marked `CANCELLED`. Historical subscription, audit and submission records are retained. A pending Plus checkout must be reconciled before the account can be deleted.

## Subscriptions

| Plan | Agent quota | Duration |
| --- | ---: | --- |
| Free (`FREE`) | 1 | Until cancelled or upgraded |
| Plus (`PLUS`) | 10 | Until cancelled |

| Endpoint | Contract |
| --- | --- |
| `GET /users/subscription-plans` | Lists the available plans, quotas and whether payOS checkout applies. |
| `POST /users/me/subscriptions` | Requests a plan with `{"plan":"FREE"}` or `{"plan":"PLUS"}`. Returns `202`, the subscription ID, `PENDING`, and the account's current quota. One request can be pending at a time. |
| `GET /users/me/subscriptions` | Returns the caller's subscription history, including pending, active, cancelled and replaced records. Pass `nextCursor` as `before` for the next page. |
| `DELETE /users/me/subscriptions/:subscriptionId` | Cancels the caller's pending request or active plan. Cancelling a pending upgrade preserves the active plan. Cancelling an active plan sets the quota to zero. |
| `GET /users/subscription-requests` | Admin only. Lists pending requests from active accounts. Pass `nextCursor` as `after` for the next page. |
| `POST /users/subscription-requests/:subscriptionId/approve` | Admin only. Activates the plan immediately when no payment is due. For payOS Plus, returns `paymentRequired: true` and the request stays `PENDING` until payment settles. |
| `POST /users/subscription-requests/:subscriptionId/reject` | Admin only. Marks a pending request `REJECTED`. |
| `POST /users/me/subscriptions/:subscriptionId/checkout` | The requester opens or resumes checkout for an approved Plus request. Returns the order code, amount, payment status and checkout URL while payable. |
| `POST /users/me/subscriptions/:subscriptionId/payment/sync` | The requester or admin refreshes the payment status directly from payOS. |
| `POST /payments/payos/webhook` | payOS notification. BKTraffic validates the checksum signature and checks the payment link status and amount with payOS before granting quota. |

Request the target plan through the same subscription API to upgrade or downgrade. Activation moves the previous plan to `SUPERSEDED` and switches the quota in the same transaction. A downgrade keeps existing agents operating. New agent creation requires available quota.

### Plus checkout

Plus costs **1,000 VND once** when payOS is enabled. Set all five `PAYOS_*` variables in the runtime environment, then register the server’s HTTPS `/payments/payos/webhook` URL in the payOS dashboard. Configure the return and cancel URLs to point to the frontend. With payOS unconfigured, the existing admin-only approval flow still works.

After approval, call the checkout endpoint and open its `checkoutUrl`. Checkout links expire after 15 minutes. After returning to the frontend, call the sync endpoint to recover from a delayed webhook. A browser redirect by itself cannot grant quota. If payOS confirms an unpaid order was closed, the user can cancel that request and submit another. An open checkout blocks rejection, cancellation and account deletion so payment can be reconciled first. Cancelling an active Plus subscription does not initiate a refund.

See the [payOS API](https://payos.vn/docs/api/) and [webhook signing documentation](https://payos.vn/docs/tich-hop-webhook/kiem-tra-du-lieu-voi-signature/).

The Free Tier routes `POST /users/me/enroll-free-tier`, `GET /users/free-tier-requests` and `POST /users/:userId/approve-free-tier` are also supported. The quota takes effect after admin approval. Existing agents continue operating after cancellation or a quota decrease, and their original slots count toward any new quota. Cancellation of Plus sets the quota to zero until another request is approved.

Request emails go to active admins and activation emails go to applicants. Configure `SMTP_URL` and `SMTP_FROM` to turn on delivery. Emails run in the background and pending requests are available in the admin API.

For an existing deployment, pause writes and run `npm run build` followed by `npm run migrate:subscriptions` before reopening the API. The command converts legacy pending requests and uses the approval audit log to identify existing Free Tier accounts with the old quota of five. Those accounts receive quota one. It preserves manually assigned quotas and can be safely rerun.

## Agent workflows

1. A collaborator calls `POST /agents` with a bearer token. The response contains `agentId` and `apiKey`. Save the key when this response arrives. MongoDB stores a SHA-256 digest of the server-generated 256-bit random key. Existing Argon2 agent hashes upgrade on the next successful authentication. User passwords still use Argon2.
2. Configure the provisioned key on the device at runtime. If your edge agent reads the `API_KEY` environment variable, export it and pass it to your existing image with `docker run --env API_KEY <edge-agent-image>`.
3. The agent sends `x-api-key` to `POST /topology/register` with a payload like `{"paths":[[[10.771,106.657],[10.7711,106.6571]]]}`. The route also accepts a single `path` and points with `lat` and `lng` properties. It returns the same `agentId` and all of its `managedNodes`. Invalid input returns `400`, requests beyond the H3 traversal budget return `422`, and requests whose paths all match existing nodes return `409`.
4. The agent sends predictions to `POST /nodes/submissions` with `x-api-key` and `Content-Type: application/json`.

   ```json
   {
     "submissions": [
       {
         "nodeId": "4d923644-1710-4ec8-8330-b185ed92dfe8",
         "predictedSpeed": 45.5,
         "confidence": 0.89,
         "timestamp": "2026-12-05T10:30:00Z"
       }
     ]
   }
   ```

   Each batch contains 1–100 rows. Speed is in km/h and must be nonnegative, confidence must be between 0 and 1, and timestamps must include a UTC offset or `Z`. Success returns `201` with `submissionIds` in input order. An invalid key returns `401`, an invalid payload returns `400`, and a node outside the agent’s scope returns `403` for the entire batch. `POST /nodes/:nodeId/submissions` and `POST /topology/nodes/:nodeId/submissions` accept the same JSON format with every row matching the URL node ID.

The authorization guards use one indexed MongoDB lookup for the key digest, agent status, and assigned nodes. The write transaction checks assignment on the agent again so that revocation or deletion cannot race with the insert. The 2 ms budget concerns the authentication and authorization guards with a warm MongoDB connection. Redis rate limiting and the database write are separate from that budget. The first authentication with an existing Argon2 agent hash includes verification and upgrade.

The control plane records predictions for downstream consumption. The old Base64 submission format has been retired. Existing binary records remain in MongoDB. Agents generate predictions, and training and aggregation run outside this service.

The machine routes share a limit of 10 requests per minute per source IP across server instances. Authentication routes have a separate limit of 10 requests per minute per IP. Both use Redis and return `503` if the rate limiter is unavailable.

`GET /topology/agents/:agentId` returns an agent’s node IDs and their stored coordinates and H3 cells. `DELETE /topology/agents/:agentId` removes the agent, then deletes any nodes that lost their last manager. These endpoints require the owning collaborator’s or an admin’s bearer token. Older nodes with unavailable coordinates return their H3 cells.

### Managing an existing agent

All routes below use the human bearer token. Agent machines continue to use `x-api-key` for topology registration and submissions.

| Endpoint | Who can call it | Effect |
| --- | --- | --- |
| `POST /agents/:agentId/rotate-key` | Owner or admin | Returns `{agentId, apiKey}` once. The previous key stops working after commit. Set the new runtime `API_KEY` on the device. |
| `PUT /topology/agents/:agentId/nodes/:nodeId` | Admin | Assigns an existing node to the agent. Repeating the assignment is safe. |
| `DELETE /topology/agents/:agentId/nodes/:nodeId` | Owner or admin | Removes the node from the agent. MongoDB deletes the node if it has no remaining references. |
| `PUT /topology/agents/:agentId/nodes` | Owner or admin | Replaces the set of node IDs with `{"nodeIds":[...]}` (up to 1,000 IDs). Owners can keep or remove existing assignments. Admins can also add existing nodes. |
| `POST /topology/agents/:agentId/nodes/:nodeId/transfer` | Admin | Moves an assignment to another active agent in one transaction. Send `{"toAgentId":"<uuid>"}`. |

Node mutations return the source agent’s updated `{agentId, managedNodes}`. A transfer retains the node ID and any third-party assignments. Submissions are authorized against the current assignments and key when the server writes the batch.

Node matching queries MongoDB once per transaction attempt. It compares the distinct cells in each input path with candidate nodes in memory, then stores new nodes and adds their IDs and reused IDs to the existing agent’s references. Keep the H3 resolution identical on all instances sharing the graph.

Successful API mutations append audit entries in the same MongoDB transaction as their state changes. Entries record actor, action, target, and selected metadata. Use collection-specific MongoDB privileges for the application identity and grant read and insert access to `audit_logs`. Use a separate operator identity for any administrative work on that collection.

### Upgrading an existing graph

Pause topology writes and run `npm run build` followed by `npm run migrate:topology`. The migration imports any legacy `client` documents and marks older agents without machine credentials as revoked. It keeps their UUIDs and topology references. Use the existing H3 resolution and rerun an interrupted migration before reopening the API.

To restore a legacy agent’s access, run `npm run --silent enroll:legacy-agent` from a trusted operator environment with `BKTRAFFIC_ADMIN_ID`, `BKTRAFFIC_OWNER_ID`, and `BKTRAFFIC_AGENT_ID`. The owner must be an active collaborator with available quota. This issues a one-time key and keeps the legacy agent’s node references. Treat the command’s JSON output as a credential.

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
| `H3RESOLUTION` | H3 resolution from 0 to 15 |
| `TOPOLOGY_OVERLAP_THRESHOLD` | Minimum overlap for node reuse, greater than 0 and at most 1 |
| `TOPOLOGY_MAX_POINTS` | Maximum coordinate points per request |
| `TOPOLOGY_MAX_TRAVERSED_CELLS` | Maximum H3 steps per request, counting repeated visits |
| `MONGODB_URI` | MongoDB connection URI including database name |
| `MONGODB_TIMEOUT_MS` | MongoDB server selection timeout in milliseconds |
| `REDIS_URL` | Redis connection URL for rate limiting and H3 coverage caching |
| `REDIS_CACHE_TTL_SECONDS` | H3 coverage cache TTL in seconds |
| `REDIS_TIMEOUT_MS` | Redis connection and command timeout in milliseconds |

## Observability

The app writes logs through NestJS. Subscription emails report delivery failures in the application logs. MongoDB holds transaction-backed mutation audit records. For optional production telemetry, follow the [NestJS Observe SDK setup](https://docs.nestjs.com/observability/sdk).

