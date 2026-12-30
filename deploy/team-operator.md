<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Team recovery and admission operators

Use the standalone [operator CLI](../apps/control-plane/src/operator.ts) from a protected administration host with Node 24 and the installed workspace dependencies. It has no listener. Neither a Workbench role nor an execution node certificate grants these operations. Keep the CLI, its environment and the operator database login outside the web and node deployments. See [team recovery](team-recovery.md) for the failover sequence.

## Establish authority

Use a trusted launcher that pins the executable, database destination, configuration and environment. Give the operator a dedicated PostgreSQL login with access to the intended control schema and the scheduler mutations, audit inserts and sequences it requires. Keep schema ownership, arbitrary SQL execution, login material and changes to the trust file outside the command caller's control. Database administrators can bypass application controls. Separate database administration from human evidence review.

- `SANDBOX_OPERATOR_DATABASE_URL` is the protected PostgreSQL URL for the operator login. Use a username, host and database without query parameters. Remote connections require verified TLS. There is no fallback to the service URL.
- `SANDBOX_OPERATOR_TRUST_FILE` names an absolute, regular JSON file in a protected directory. The file must belong to root or the launcher account and reject group and world writes. Protect the directory and file against replacement. Pin one deployment, login, independent reviewer, public key and allowed pool per configuration.

| Trust field | Value |
| --- | --- |
| `deploymentId` | Stable unique deployment identifier shared by all its operator configurations |
| `database`, `schema`, `operator` | Exact database, application schema and PostgreSQL login. Both session and effective user must match |
| `reviewer` | Identifier of the independent human who verifies the external records. Must differ from the login |
| `reviewKey` | Standard base64 of the reviewer's Ed25519 SubjectPublicKeyInfo in DER format. Keep the signing key exclusively with the reviewer |
| `allowed` | One scope object listing all authorized organization and project pairs in that pool |

Scope always contains `poolId` and a nonempty `projects` array of unique project IDs with their organization IDs. A project action names exactly one pair. A pool action names every project currently assigned to that pool, including projects of other organizations. A missing or extra pair blocks the action. For a shared pool the reviewer must be authorized to review its entire affected scope.

## Inspect before acting

Commands read one UTF-8 JSON object from stdin, up to 256 KiB. Use ordinary JSON string and integer encodings. Whitespace between tokens is allowed for requests. Duplicate properties, ambiguous encodings, unknown fields and extra arguments fail. Identifiers use 1–128 ASCII letters, digits, underscores, periods, colons or hyphens. The values `.` and `..` are reserved. Keep credentials, customer content and raw evidence out of requests and evidence references.

A project status request looks like this.

```json
{
  "scope": {
    "poolId": "dedicated",
    "projects": [{ "organizationId": "lab", "projectId": "build" }]
  },
  "runId": "run_example"
}
```

Run from the repository root. These three commands use read-only transactions.

```sh
node apps/control-plane/src/operator.ts status < status.json
node apps/control-plane/src/operator.ts outbox < outbox.json
node apps/control-plane/src/operator.ts receipt < receipt.json
```

- `status` accepts `scope` and optionally `runId`. It returns pool isolation and freeze state, project gates, the configured image and approval digest. Run details include current attempt, node, volume generation, head, intent and proof flags. Obtain boot identity separately from the trusted node inventory.
- `outbox` accepts `scope`, `source` set to `scheduler` or `audit`, optional decimal string `after` and optional integer `limit` from 1 to 100. Follow `nextAfter` with the same scope and source. It lists pending metadata without leasing, acknowledging or pruning deliveries. Reinspect from the beginning after concurrent deliveries. A delivery cursor is not a recovery checkpoint.
- `receipt` accepts `scope` and the plan's `operationId`. It returns the committed audit record with the actors and evidence digests. Inspect every affected project after a pool change.

## Export two usage windows

Run the read-only `ledger` command under the trusted launcher for one allowed organization and project. Use a dedicated read identity, restrict access to the output and retain the operator session record. Provide canonical UTC timestamps with three fractional digits. The split belongs to the second period. The complete interval must be positive on both sides and at most 366 days long.

```json
{
  "scope": {
    "poolId": "dedicated",
    "projects": [{ "organizationId": "lab", "projectId": "build" }]
  },
  "from": "2026-01-01T00:00:00.000Z",
  "split": "2026-02-01T00:00:00.000Z",
  "to": "2026-03-01T00:00:00.000Z"
}
```

```sh
umask 077
node apps/control-plane/src/operator.ts ledger < periods.json > readings.json
```

Use a new destination for each capture and retain it only after a successful exit. The portable runtime accepts `./node apps/control-plane/dist/operator.js ledger` from its root. The ordered cursor, alternate deliveries and both cleaned success counts use one read-only repeatable-read transaction. A success counts at its finish time. Output includes the deployment, pool, organization, project, transaction start time, window boundaries and public entries under `sandbox.ledger.v1`. Alternate delivery IDs follow the canonical postings with their own recorded timestamps. Repeating an identical ID creates no additional observation.

The command fails without a partial report above 50,000 deliveries or 32 MiB of serialized JSON including the final newline. Use the matching comparison tool with the separate `--ledger` input for captures above 16 MiB. Missing originals for a correction also fail. Use the streaming export below for a size error or widen the horizon to include a linked original. If no valid horizon fits, keep review blocked. Retain the capture with a separately verified source inventory, infrastructure invoice, rejected total and success count for each window. Include evidence for a zero rejected total. Follow [the reconciliation procedure](costs.md#compare-an-operator-capture). A capture cannot grant admission, approve settlement or collect payment.

### Stream a v2 capture

Use the same single-project request and protected launcher. Pass one unused file path in a trusted directory on a filesystem that supports hard links. Keep the directory private and reserve space for the whole capture.

```sh
umask 077
node apps/control-plane/src/operator.ts ledger-stream ledger.ndjson < periods.json
```

The operator checks the login, schema, project and pool, counts cleaned successes and reads both ordered cursors in one read-only repeatable-read transaction. It fetches up to 512 rows at a time. The destination appears only after commit and a successful file sync. An existing file or symlink blocks publication. On failure the operator removes its private temporary file. After a crash inspect any leftover `.ledger-*.tmp` files and keep them out of review.

Standard output contains only `sources`, `duplicates`, `bytes` and `sha256` in one JSON object. Verify the byte count and lowercase hexadecimal SHA-256 digest over the complete file, including the last LF. Use the [streaming comparison](costs.md#stream-two-large-windows) with an independent inventory. The original `ledger` command retains its v1 format and limits.

Each line is one compact UTF-8 JSON object followed by LF. Blank lines are invalid. The limits are 4,096 bytes per line including LF, 2,000,000 combined deliveries and 2 GiB for the entire file.

1. The header contains `format` set to `sandbox.ledger.v2`, `deploymentId`, `organizationId`, `projectId`, `poolId`, `readAt` and `windows`. Each of the two adjacent windows contains `from`, `to` and `successes`.
2. Each canonical posting is a public `Entry` object. Every reversal and correction must link to the matching history inside the capture.
3. Each alternate delivery contains only `entryId`, `canonicalId` and `recordedAt`. It must reference a canonical measurement. A reference to a reversal fails the export. An alternate can share its original's timestamp or arrive later.
4. The final line contains `sources` and `duplicates`, the respective row counts for the two sections.

Delivery IDs are unique across both sections. Each section follows nondecreasing recording time with ID as the tie-breaker in PostgreSQL. No delivery may be later than the transaction timestamp `readAt`. A missing link, conflicting ID, invalid time or exceeded limit fails the entire export.

## Verify and apply one change

Prepare a request with exactly four fields. Use an immutable, deployment-unique evidence reference and the SHA-256 digest of the independently retained evidence bundle. The example illustrates the format only.

```json
{
  "scope": {
    "poolId": "dedicated",
    "projects": [{ "organizationId": "lab", "projectId": "build" }]
  },
  "command": { "action": "pause", "gate": "admission" },
  "evidence": "incident-42-decision-1",
  "evidenceDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

1. Run `node apps/control-plane/src/operator.ts plan < request.json > plan.json` with a private umask. Planning is read-only. Review the full operation, deployment, scope, evidence reference, target and expiry. Preserve the operation ID before attempting a write.
2. The named reviewer independently checks the source records, digest, affected systems, current inventory and authorization for this exact decision. For a hardware change verify the platform's signed records and the actual guest, image, lease, key revocation and destruction state. The CLI validates the reviewer signature and scheduler constraints. It cannot inspect the physical infrastructure or establish the truth of a reference.
3. Only after human verification, sign the **exact bytes** of `plan.json`, including the trailing newline, with the pinned Ed25519 key using pure Ed25519. Return the detached 64-byte binary signature to the operator. Keep the signed plan, signature, reviewer key identity and underlying records in independent protected retention. Never reformat the plan or automate approval.
4. Run `node apps/control-plane/src/operator.ts apply /absolute/path/to/review.sig < plan.json`. The command rechecks the signature, login, primary process start time, current state, scope and ten-minute validity using database time. The scheduler mutation, its history and one immutable audit record per affected project commit together. The audit outbox carries the evidence reference, evidence digest and signed plan digest. Configure independent [audit retention](../apps/control-plane/README.md) separately.

An evidence reference can commit once per deployment. Duplicate application, state changes, identical settings, stale proofs and expired plans fail. A lost response or `unknown_outcome` requires a receipt lookup and an independent state check. A missing receipt after restore does not establish that an action never occurred. Reconcile the external records before making a new decision. Do not assign a fresh reference just to retry a previous action. Preserve failed command results in the protected administration log. Rejected transactions produce no committed change receipt.

## Command fields

Each command contains `action` and only the fields listed below. Every change, including a pause or withdrawal, requires a new reviewed plan.

| Action | Scope | Additional fields and checks |
| --- | --- | --- |
| `freeze` | Pool | None. Isolate the previous writer and close ingress first. Freezing quarantines nodes and places uncertain work in recovery |
| `thaw` | Pool | None. Verify current revocations, inventory, storage generations, actions absent from the restored database and outstanding receipts. The scheduler rejects unresolved attempts or uncertain rows |
| `pause`, `resume` | Project | `gate` is one of `admission`, `capacity`, `isolation`, `storage`, `recovery`, `settlement`. Verify the affected subsystem independently before resuming. External billing and storage systems must enforce their own stops |
| `fence` | Project | `runId`, `attemptId`, `nodeId`, `volumeId`, positive decimal string `generation`, `receipt` and `method` of `storage_revoked` or `powered_off_unmounted`. Verify provider revocation or independent power-off and unmount first |
| `attest-destruction` | Project | `runId`, `attemptId`, `nodeId` and the exact independently verified hardware removal `receipt`. The completion must present the same receipt |
| `resolve` | Project | `runId`, `attemptId`, `nodeId` and `completion`. For an existing start intent in recovery, require verified cleanup and prior volume fencing or hardware destruction where applicable |
| `resolve-duration` | Project | `runId`, exact `attemptId` and `nodeId` (explicit null for an absent ID), verified `startedAt` and integer `durationMs`. Requires confirmed cleanup and an outstanding unknown measurement |
| `reconcile-restore` | Project | `runId`, `volumeId` or explicit null, and `proof`. Only for a frozen pool and a restored recovery row without a durable start intent |
| `rejoin` | Pool | `nodeId` and `bootId`. Confirm fresh empty inventory, no outstanding jobs and the node's isolation and storage controls |
| `review` | Project | `approval` for a hardware policy, backed by externally verified gate evidence |
| `withdraw` | Project | None. Withdraw the existing hardware approval. Inspect active work separately |

A `completion` carries `outcome` (`succeeded`, `failed`, `canceled`, `timed_out` or `interrupted`), `durationMs`, `cleanupReceipt`, optional `cleanupMs` and, for hardware, `destructionReceipt`. Keep the optional `executionStartedAt` exactly as recorded by an upgraded worker. Use UTC with milliseconds and a trailing Z. Use null for an unknown duration. The scheduler retains the hold for later reconciliation.

### Reconcile held execution time

Use `status` with the affected run and check the [original worker evidence](node.md#upgrade-the-measurement-protocol), committed cleanup and the unresolved ledger entry. When independent evidence establishes the full execution interval, submit `resolve-duration` through the same plan and signature flow with a new evidence reference and digest. Supply the observed UTC start with milliseconds and a trailing Z. It must follow creation, be no earlier than any start intent and be no later than any start acknowledgment. The entire interval must fit within the task lifetime and timeout. Never infer zero from a missing acknowledgment.

Check the plan's `durationQuote` before signing. It lists the original budget hold in `releaseMicros` and the CPU, memory and total amounts in `cpuMicros`, `memoryMicros` and `computeMicros`. The service rechecks the current attempt, original rates, quote and outstanding hold when applying the signed plan. It posts the reversal, measured replacement and project audit together. Read the operation receipt after a lost reply. A previously reversed or settled measurement is ineligible. Keep disputed or unsupported quantities under review.

A restore `proof` carries `inventoryReceipt` and `result`. Use `never_started` only when independent inventory proves no start. For `interrupted` include `cleanupReceipt` and, for hardware, `destructionReceipt`. For a volume add `storage` with `receipt` and `revokedThrough`, the decimal string of the highest externally revoked generation. Keep unverified work frozen.

A hardware `approval` includes a future UTC `validUntil`, matching `imageDigest`, at least two distinct `failureDomains`, two distinct `settlementWindows`, `signedOffBy` equal to the reviewer and `unresolvedBlockers` equal to zero. Supply external references for `isolationReview`, `storageReview`, `networkReview`, `previewReview`, `cacheReview`, `imageProvenance`, `keyRevocation`, `capacityDrill`, `failoverDrill` and `restoreDrill`. Keep shared admission closed until these checks pass. A recorded review cannot substitute for independent security, capacity, recovery and settlement acceptance.

## Verification

Run `pnpm --filter @sandbox/control-plane test -- test/operator.test.ts`. Set `SANDBOX_TEST_DATABASE_URL` only to a disposable loopback PostgreSQL database with schema creation rights. Database tests create and remove a unique schema. They exercise the CLI as a separate process with generated review keys and synthetic evidence, including a real audit-lock failure. Without this setting the database cases are skipped.

Run `pnpm --filter @sandbox/control-plane exec vitest run test/ledger-stream.test.ts` for the independent v2 checks. The database cases use the same disposable database setting. They include a 51,200-source capture with 51,201 alternate deliveries. The two-million boundary check uses a generated PostgreSQL view and stops at the header to test the count limit without writing a full-size file.
