<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Sandbox control plane

This optional Node 24 service mounts the shared Workbench, authenticates an organization, and coordinates dedicated projects with PostgreSQL and `@sandbox/control`. It runs independently of the standalone Go daemon. A project boundary controls API access. Separate trust domains still need separate infrastructure and storage identities. See the repository [security guide](../../SECURITY.md) and [licensing map](../../LICENSE). The core uses AGPL-3.0-only, with commercial terms available by separate agreement. Retain third-party notices for the locked dependency set.

## Run

For a relocatable installation, use the [offline team service build](../../deploy/offline-web.md#run-a-portable-team-service). The included launcher supplies the matching Workbench and source archive.

For development, install the workspace lock with pnpm. Run the commands below from the repository root. The source entry point uses Node's TypeScript support. `pnpm --filter @sandbox/control-plane build` also emits `dist/main.js`. Keep `migrations/` next to `dist/` and deploy the matching workspace packages and runtime dependencies.

1. Supply `SANDBOX_DATABASE_URL` through the service's protected environment. Use a dedicated PostgreSQL database with a private schema and search path. The connection URL requires a username, host and database, without query parameters. Use loopback for local development. Remote connections require verified TLS. Use a schema owner for migrations and a separate least-privileged login for the service.
2. Take a consistent backup. Apply `node apps/control-plane/src/main.ts migrate`. The migration lock, ordered SQL files, checksums and scheduler install share one transaction. Re-running validates prior checksums. On an incompatible version stop and restore a matching program and database into an isolated recovery environment. Reconcile grants, queue receipts, node journals and volume fences before reopening writes.
   Scheduler schema 3 builds the project ledger index in that transaction. Drain writers, budget index space and test migration timing on a restored copy. Check readiness before switching traffic. If migration times out, the transaction rolls back. A downgrade requires the previous service and its matching database backup.
3. Set `SANDBOX_ORIGIN` to the exact public HTTPS origin without a trailing slash. Forward the original Host header through a trusted TLS terminator to `127.0.0.1` on `SANDBOX_PORT` (default 7461). Disable buffering for event streams. Apply independent source and connection limits at ingress. Suppress query strings, authorization headers, cookies, operation keys, bodies and callback URLs in proxies, PostgreSQL parameter logs and diagnostics.
4. Configure the optional integrations below. Run `node apps/control-plane/src/main.ts provision < project.json` with operator-controlled input. Run `node apps/control-plane/src/main.ts serve`. The API listens on loopback. `/healthz` checks liveness. Startup and `/readyz` require the expected schema and a writable PostgreSQL connection. During failover, a standby or a read-only session fails this check. Repoint the service to the verified writer before resuming traffic. SIGTERM and SIGINT withdraw readiness, terminate event streams, stop new sweeps and close the listeners with a ten-second connection drain before releasing the database pool.

The provisioning document uses literal issuer and subject identifiers. Supply the verified image digest of a preloaded image. The example below provisions management first. Add the policy object on first provisioning or by submitting a matching document once for an unconfigured project.

```json
{
  "organizationId": "studio",
  "organizationName": "Studio",
  "issuer": "https://identity.example",
  "ownerSubject": "owner-subject",
  "projectId": "design",
  "projectName": "Design",
  "operatorSubject": "operator-subject"
}
```

The optional `policy` object requires `trustDomain`, `poolId`, `imageDigest` (sha256 followed by a colon and 64 lowercase hex digits), `arch` (amd64 or arm64), `maxConcurrent`, `maxQueued`, `softLimitMicros`, `hardLimitMicros`, `cpuSecondMicros` and `gibSecondMicros`. Optional `maxCpus`, `maxMemoryMB` and `maxTimeoutSeconds` default to 1, 512 and 300. Reserve each pool for its approved trust domain. Only an offline operator can configure the pool, trust domain, architecture, image and rates. Project administrators can subsequently change queue and budget limits with a revision check.

### Node endpoint

Leave all node settings unset to disable the endpoint. Setting any requires the complete set. Use a dedicated internal interface and a dedicated client CA. The separate HTTPS listener accepts the scheduler's authenticated `POST /node/v1` protocol over TLS 1.3. The management API never accepts node commands.

| Setting                                     | Value                                     |
| ------------------------------------------- | ----------------------------------------- |
| `SANDBOX_NODE_BIND` and `SANDBOX_NODE_PORT` | Explicit local IP literal and port        |
| `SANDBOX_NODE_CA_FILE`                      | PEM CA for node certificates              |
| `SANDBOX_NODE_CERT_FILE`                    | PEM server certificate chain              |
| `SANDBOX_NODE_KEY_FILE`                     | Private PEM server key, owner access only |

Use `node apps/control-plane/src/main.ts provision-node < node.json`. The document contains `projectId` and `node`. The latter carries `nodeId`, `poolId`, `fingerprint` (lowercase SHA-256 digest of the client leaf DER, without separators), `arch`, `location`, `failureDomain`, `capacity`, `cpus`, `memoryMB` and `images`. Provisioning checks the project, pool, architecture and approved digest in one audited transaction. A node must report its actual capabilities before claiming work. Keep storage unavailable on the node until independent ownership, fencing and recovery have been configured. Queued work and leases survive shutdown. Never manually retry an execution whose start is uncertain.

### Workbench, source and read compatibility

`SANDBOX_UI_DIR` optionally points to the built `internal/web/ui` directory. The service returns the team-mode index at `/` with a fresh style nonce and serves `boot.js` and supported assets below `/static/ui/`. `SANDBOX_SOURCE_ARCHIVE` names the matching archive served anonymously at `/source.tar.gz`. Supply it for network distribution and include matching installation material and the active node sources. Keep both inputs immutable and separate from private configuration.

An optional owner-only `SANDBOX_READERS_FILE` contains a JSON array of `{projectId,origin,token}` records. Each origin must be a distinct HTTPS endpoint dedicated to exactly one project with a read credential. Use an independently authorized read replica or isolated read gateway. Never attach two writers to the same volume. Configure no reader if isolation or ownership cannot be established.

For `/v1`, sessions must send `X-Sandbox-Project`. A single-project service token can omit it. A conflicting header is rejected. `GET /v1/info` reports negotiated team features and leaves immediate execution disabled. `POST /v1/jobs` returns 429 on authorized requests. The Workbench Workspaces tab opens the project reader as a read-only view. A viewer sees volume information and snapshots. An assigned developer can open files and reports for the permitted volumes. The read gateway supplies volume summaries, files, snapshots, exports, job summaries and authorized workspace reports. Absent readers fail closed. Attachment responses recheck access during transfer. No pairing, writes, terminal or preview routes are advertised. Team receipts are visible under both API versions. Use v2 for queued runs.

## Identity and roles

Set `SANDBOX_OIDC_ISSUER`, `SANDBOX_OIDC_CLIENT_ID` and `SANDBOX_OIDC_CLIENT_SECRET_FILE` together. The secret file must be owner-only. `SANDBOX_OIDC_NAME` customizes the public display label. Register exactly `{origin}/auth/oidc/callback` for code flow, client secret basic, S256 PKCE and signed ID tokens with `auth_time`. Configure the provider to include a string array `groups` in ID tokens when group mapping is needed. Without an issuer, OIDC discovery stays disabled. No default user or bootstrap password is created.

- `GET /auth/session` returns `authenticated` and public `providers`. A browser session also returns `credentialId`, `serverTime` (the database clock), `expiresAt`, `subject`, `recent` and `csrfToken`. Start browser login via `GET /auth/oidc/start`. Add `?reauth=1` for an explicit recent authentication. The single-use challenge expires after five minutes. Sessions last at most 15 minutes and end no later than ID token expiry.
- Browser clients can supply `X-Sandbox-Session-Id` with the session discovery `credentialId` on same-origin requests. A valid cookie from another login then fails with `401 session_changed`. Clear the old view and rediscover the login. The header carries a precondition only. Existing clients may omit it. Never substitute it for a cookie or CSRF token.
- Cookie writes require the exact `Origin` and `X-CSRF-Token`. `POST /auth/logout` takes `{}` and retires the server session. Service credentials use an Authorization Bearer header. Mixed credentials are rejected. Management writes and audit exports require authentication within five minutes.
- Use `node apps/control-plane/src/main.ts sync-directory` with JSON stdin containing `issuer`, `subject`, `enabled`, `groups` and an increasing decimal string `revision`. Synchronization expires current sessions. The allowed groups intersect the next signed assertion. A disabled subject cannot log in. Feed removals promptly from the directory. The service cannot observe upstream changes until synchronization or a new login.

| Binding         | Effective grant                                                           |
| --------------- | ------------------------------------------------------------------------- |
| `viewer`        | Project status and summary events                                         |
| `developer`     | Own ephemeral runs, authorized workspace runs and file reads              |
| `data-admin`    | Metadata and backup export for explicitly assigned volumes                |
| `project-admin` | Project membership, scoped service credentials, limits, summary and usage |
| `operator`      | Operator-provisioned node management, summary and usage                   |
| `auditor`       | Audit query and recent-authentication export                              |

Run list, detail and projection reads include a scoped `canCancel` hint. A mixed viewer and developer can see another member's task without receiving a cancellation action. The server checks control of the resource and its revision again on every cancellation. A projection includes the latest 100 visible runs and an optional `nextRunCursor`. Supply it as the runs list cursor within the same project and authorization revision. No database migration is needed for these optional fields.

Roles combine on exact user and group bindings inside the issuer's organization. An empty volume list grants no volume access. Membership changes cannot grant platform operations or change the caller's own bindings. A service account has only its explicit permissions and volume list. Rotation invalidates the previous credential generation. Revocation prevents new access while already admitted work retains its independent queue and cleanup state.

### Keycloak interoperability

Use the HTTPS realm issuer including its `/realms/{realm}` path. Register a confidential OpenID Connect client with the standard authorization code flow, client authentication and S256. The control plane requests only `openid`. For group grants, add a Group Membership mapper directly to the client or a default client scope. Include `groups` in the signed ID token. Match the emitted values exactly to project group bindings. For example, with full group paths disabled, the top-level group `builders` maps to the subject `builders`. Use unique group names or retain full paths when names can collide. Keep directory administration credentials separate from the login client.

Removing a user from the provider group alone does not notify an existing control-plane session. Deliver the change through `sync-directory` promptly. A fresh login with a reduced signed group set also retires older sessions. Verify that an already open event stream receives a reset, the old cookie returns 401, and a user with no remaining grants cannot see the project after signing in again.

## HTTP contract

JSON mutations use `Idempotency-Key` (8–128 letters, digits or `_.:-`) except logout. Reuse a key only with the identical request and credential. Changed intent returns 409. A response carries `X-Operation-Id`. Lost admission responses can be reconciled by key. Retry read operations with capped backoff. Never automatically replay secret issuance. A replay omits the token, so revoke an unrecovered credential before replacement. Existing-resource writes require a quoted decimal `If-Match` revision. Missing preconditions return 428, stale ones 412. Errors use `{error:{code,message}}`.

`GET /v2/projects` lists current grants, roles, permissions and authorization versions. An organization owner can `POST /v2/projects` with `{organizationId,name}`. All paths below are relative to `/v2/projects/{projectId}`. Paged results contain `items` and optional `nextCursor`. Pass `cursor` and `limit` (1–100, default 50).

| Route                                                                      | Input or result                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET, POST /members`                                                       | Page or create `{kind,subject,role,volumeIds?}`. Kind is user or group                                                                                                                                                               |
| `PUT /members/{id}`, `POST /members/{id}/remove`                           | Replace role and volume list, or remove with `{}`                                                                                                                                                                                    |
| `GET, POST /service-accounts`                                              | Page or issue `{name,permissions,volumeIds?,ttlSeconds}`. TTL 60–2592000. Eligible permissions are `runs:read`, `runs:submit`, `runs:cancel`, `events:read` and `usage:read`. Submitting, canceling or subscribing requires run read |
| `POST /service-accounts/{id}/rotate`, `POST /service-accounts/{id}/revoke` | `{ttlSeconds}` or `{}`                                                                                                                                                                                                               |
| `GET /audit`, `POST /audit/export`                                         | Query parameters or JSON page options, optional `operationId`. Each export page is audited                                                                                                                                           |
| `GET, PUT /policies`                                                       | Read `{revision,policy}` or update queue and budget limits                                                                                                                                                                           |
| `GET /nodes/{id}/impact`                                                   | Requires `nodes:manage` and a pool dedicated to this project. Returns `{nodeId,state,revision,capacity,active,runIds}` from one snapshot.                                                                                            |
| `GET /nodes`, `POST /nodes/{id}/drain`                                     | Page or drain a dedicated node with `{}`                                                                                                                                                                                             |
| `GET /usage`                                                               | Reservations, spend, unknown items and budget status                                                                                                                                                                                 |
| `GET /ledger`, `GET /costs`                                                | `usage:read` required. Supply ISO timestamps `from` inclusive and `to` exclusive, at most 366 days. Ledger is paged. Costs return the per-meter sums, source IDs, unknown and rejected items, reversals and cost per success         |
| `GET, POST /runs`                                                          | Page or submit `{command,volumeId?,cpus?,memoryMB?,timeoutSeconds?,queueSeconds?}`. 202 records admission                                                                                                                            |
| `GET /runs/{id}`, `POST /runs/{id}/cancel`                                 | Current state or versioned cancellation with `{}`                                                                                                                                                                                    |
| `GET /operations`, `GET /operations/{id}`, `GET /operations/by-key/{key}`  | Current credential's admissions. Read the resource for actual completion                                                                                                                                                             |
| `GET /projection`, `GET /events`                                           | Consistent snapshot, then metadata-only changes                                                                                                                                                                                      |

### Project ledger reads

The default ledger response stays `{items,nextCursor?}`. Use `limit` from 1 through 100 and pass the previous `nextCursor` unchanged. The service orders postings by their full database timestamp and entry ID. A cursor outside this project or interval returns 410. An anchor at the end of the result returns an empty page. Every request checks `usage:read` again.

For one consistent page and summary, send `GET /ledger?from=...&to=...&summary=include`. The response adds `costs` and a 64-character hexadecimal `revision`. A later page can send `summary=<revision>` to omit the unchanged summary. Reuse the previous costs only for the matching revision, credential, authorization scope, project and interval. A change returns the new summary with the page. Drop cached amounts when access changes. Standalone `GET /costs` remains available.

The `units` map in both types of cost response uses [exact storage quantities](../../deploy/costs.md#exact-storage-quantities). The keys in `units` and `byMeter` match. A large storage sum may be a decimal string even when every entry on the page is numeric. Amounts, individual postings and all other sums keep their existing types. Consumers must accept a return to number form after corrections. Update the web bundle and clients before enabling longer windows. Existing safe totals are unchanged. Older consumers may reject a previously unrepresentable window. No database migration or rewrite of old postings is required.

Each page sees a fresh read-only snapshot. A running project can add late postings or reversals between requests. For one consistent two-window inventory use the [offline operator](../../deploy/team-operator.md#export-two-usage-windows).

For an unknown runtime after cleanup, [review the original hold and cost of a verified correction](../../deploy/team-operator.md#reconcile-held-execution-time) with the signed operator command. This operation stays off all HTTP listeners.

Use the [offline operator](../../deploy/team-operator.md#stream-a-v2-capture) to export two complete billing windows from one PostgreSQL snapshot. Keep this privileged operation separate from the interactive ledger pages. Verify the private capture and independently sourced inventory with the [cost comparison tool](../../deploy/costs.md#stream-two-large-windows).

### Event stream

Start with `projection.cursor` in the `Last-Event-ID` header. Each SSE `change` contains `id`, `previous`, `projectId`, `authzVersion`, `entity`, `resourceId`, `revision` and `kind`. Apply before advancing the cursor, deduplicate by ID and compare decimal revisions as integers. Discard the view on a gap, `reset` or 410. Clear identity-scoped data on access loss. If streaming fails, use `GET /events?poll=1` with the same header and advance to the returned page cursor after applying `items`. Honor `Retry-After`, stop polling on reconnect and never put credentials in URLs.

## Audit archive and testing

The primary database writes an immutable audit row and enqueues delivery within the admission transaction. Apply [retention.sql](migrations/retention.sql) as the archive owner in a trusted schema on independent storage. For an existing archive, pause delivery and apply the same file before updating the worker. It adds a receipt view and preserves stored rows. Grant the delivery identity schema usage, `INSERT (id, record)` and `SELECT (id)` on `sandbox_audit_archive`, and `SELECT` on `sandbox_audit_receipts`. Keep schema creation, reading record bodies, updates and deletion with separate identities. The primary worker needs SELECT on audit and SELECT, UPDATE and DELETE on the delivery queue.

Use `SANDBOX_ARCHIVE_DATABASE_URL` with the archive writer identity and run `node apps/control-plane/src/main.ts deliver-audit` repeatedly from a scheduled worker. Each invocation compares up to 100 records with destination receipts in one archive transaction before acknowledging the source. The archive computes both digests from its own JSONB representation. Exact retries are safe after a lost acknowledgement. A missing view, unequal receipt or unavailable archive leaves the batch queued. Alert on delivery failures and the age of the oldest queue entry. For a mismatch, stop the worker, retain both histories and have the archive owner reconcile the destination independently before resuming. Never discard the queue or replace a retained event to clear a conflict. Configure retention, legal holds, backup and recovery separately at the destination. A receipt confirms delivery at that time. It does not prove continued retention or protect a compromised archive owner.

Run `pnpm --filter @sandbox/control-plane typecheck` and `pnpm --filter @sandbox/control-plane test`. Set `SANDBOX_TEST_DATABASE_URL` to a disposable loopback PostgreSQL database with CREATE SCHEMA permission and run `pnpm --filter @sandbox/control-plane test:postgres` for the database suite. The suite creates and drops its own schemas, exercises signed synthetic OIDC responses and performs no live provider login. Without this variable database tests are skipped. Dedicated infrastructure, a real provider, storage recovery and database failover require separate deployment acceptance.

## Operational extensions

Deploy every numbered migration, including the transfer registry, before starting the service or operator CLI. Use the same release for both. Run the [database recovery rehearsal](../../deploy/team-recovery.md) and inspect the [approval workflow](../../deploy/team-operator.md) before granting writers. The [encrypted transfer vault](../../deploy/team-transfers.md) is optional. Its restore creates a fresh stopped standalone volume and never redirects a running project.

Use [dedicated compute](../../deploy/node.md) for temporary jobs. Enable [persistent execution](../../deploy/node-storage.md) only for a single project in an independently verified storage location. The [hardware build](../../deploy/hardware.md) excludes this storage path. Keep shared hosting and external billing closed pending [independent evidence review](../../deploy/hosting-review.md).

The project-scoped info response includes the authorization version returned by project discovery. The SDK checks this version before accepting a cached identity. Validate admissions, cancellation races and lost responses with the [two-organization queue exercise](../../deploy/soak-team.md). Use a disposable database for its protocol test. The synthetic peer reports do not establish node capacity.

### Reviewing a drain

Request the impact before draining. It includes all runs on this node in the current project awaiting cleanup, sorted by ID, including terminal runs with outstanding cleanup. A history page cannot substitute for this list. The limit is 10,000 IDs. An inconsistent count fails with 503. A shared pool returns `403 shared_pool`.

Submit `POST /v2/projects/{p}/nodes/{id}/drain` with `{}`, an idempotency key and the quoted revision in `If-Match`. A replacement run changes the revision even if the count stays constant. On 412 fetch the current projection and impact and ask the operator to review the new list. Resolve an uncertain write by its original key before attempting another action. A drain stops new placements. Active work continues.
