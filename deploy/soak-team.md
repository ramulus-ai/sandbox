<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Exercise the project queue

Run the Node 24 caller on a private Unix host with the [TypeScript SDK](../sdk/typescript/README.md) built from this checkout. Use an isolated deployment with synthetic data. This exercise creates real jobs and consumes project budgets. Keep automatic external billing disabled. Reserve two distinct organizations and a different dedicated project in each. Arrange at least three independent execution nodes across their pools before a scheduled run. Verify pool membership, trust domains, provisioned limits and spare capacity independently.

## Prepare the targets

Issue one service account in each project with exactly `runs:read`, `runs:submit`, `runs:cancel` and `usage:read`, no volume grants and a lifetime covering the exercise and drain. Configure the network as `none`. Pin the images and verify the worker can run the fixed commands described in [the workload](soak.md#load-and-observations). Each project needs at least one CPU, 32 MiB of memory, a timeout ceiling of at least 12 seconds and a measured concurrency limit between 1 and 128. Check the maximum queue depth, request rate, log storage, receipt retention and budget for the planned duration.

In a private directory outside the repository, create three separate regular files owned by the caller with mode 0600 or 0400. Use two distinct test tokens in the token files. Replace the example origin, project identities, capacities and image digests in `team.json` with the actual test configuration. The token paths resolve relative to that file. Use an HTTPS origin or numeric HTTP loopback.

```json
{
  "synthetic": true,
  "baseUrl": "https://control.example",
  "projects": [
    {
      "organizationId": "studio",
      "projectId": "garden",
      "image": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      "capacity": 2,
      "tokenFile": "garden.token"
    },
    {
      "organizationId": "lab",
      "projectId": "orchard",
      "image": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      "capacity": 1,
      "tokenFile": "orchard.token"
    }
  ]
}
```

Set `private` to that directory. Choose a new journal path each time.

```sh
pnpm --filter @sandbox/sdk... build
node scripts/soak-team.mjs --allow-synthetic --target "$private/team.json" \
  --out "$private/team-short.jsonl" --seconds 30
```

Rehearsals allow 15–900 seconds with a 15-second drain. For the scheduled exercise use `--hours 48` in place of `--seconds 30` and allow ten additional minutes to drain. Both accounts must pass preflight before either submits. Preflight checks the two scopes, identity and authorization revisions, permissions, selected image, isolation, resource limits and available budget. Reconcile any outstanding activity independently. Neither account can inspect all users' runs.

### Run the shared hosting exercise

Use `--hours 72` only on the isolated hardware evaluation infrastructure. Provision both synthetic projects with the approved hardware policy. Use credentials covering 72 hours, the ten-minute drain and setup time. Ensure approvals and leases will remain valid. A dedicated target stops the pair before submission. This mode maintains the full requested concurrency throughout each of the 72 hours. Both projects refresh their scope, image, isolation, limits, credential and authorization revision before starting the next hour. Any mismatch stops new work in both. An outstanding hold can belong to the previous hour. Final drain still requires every hold cleared.

```sh
node scripts/soak-team.mjs --allow-synthetic --target "$private/team.json" \
  --out "$private/hardware.jsonl" --hours 72
```

Arrange the two-domain exercise, worker observations, spare capacity and storage recovery independently. The caller handles synthetic jobs. It cannot establish actual slot availability, physical failure domains, hardware enforcement or the safety of an endpoint. Use the [offline review](hosting-review.md) for the separate evidence. Keep public admission and external billing disabled.

### Reconcile the team journal offline

Use a private immutable copy on Unix with Node 24. Keep `scripts/audit-team.mjs` and `scripts/audit-soak.mjs` together. No SDK, server, credentials or signing material are needed.

```sh
node scripts/audit-team.mjs --rehearsal --samples "$private/team-short.jsonl"
node scripts/audit-team.mjs --hours 48 --samples "$private/team.jsonl"
node scripts/audit-team.mjs --hours 72 --samples "$private/hardware.jsonl"
node scripts/audit-team.mjs --hours 72 --samples "$private/hardware.jsonl" \
  --capacity "$review/capacity.json"
```

Select exactly one duration matching the original run. Exit 1 indicates incomplete evidence or a mismatch. Check the reason and row count privately against the original journal. Exit 0 means the recorded caller events agree with the schedule and summaries. The report always leaves `productionVerified` false. Keep original receipts, incident timings, worker observations and fault attribution for independent review. Rehearsals yield no qualifying hours. Older short journals without `started` use the first phase start minus its offset. Scheduled submissions need a new run with the explicit UTC start.

The reader streams the original JSONL bytes and checks contiguous rows, the two distinct scopes, actor identity refreshes, injection and task order, active concurrency, clock order, distinct admissions across both projects, result attribution, cleanup and drain. Each phase's counts, throughput and latency percentiles are rebuilt. It reports each project's largest interval between submissions, including the start and end. It allows a 70-second request deadline plus two seconds of clock and scheduling slack. Only the observed delay at a hardware hour's identity refresh extends that gap. Investigate any unexplained interruption independently. Keep the [journal reader limits](audit-soak.md#bounds-and-review-limits) for files and lines. Memory includes one digest per admitted run and per-phase timing bins. Plan for the full advertised duration.

For the optional 72-hour comparison, put the lowercase SHA-256 of the original journal in `capacity.json` as `samplesRef`. Use the recorded `started` instant and the exact ten-minute drain. The auditor compares both projects' combined hourly totals, regular requests, failures, expected failures, timeout and cancellation probes, and unknowns. Ordinary refusals stay in the failure denominator. This comparison assumes the journal accounts for all submitted traffic. Keep worker measurements of `minSlots`, `pendingCleanup`, actual machines and fault intervals separate. A reclassification or other traffic requires an independent reconciliation. Keep the original counts intact. A hash binds the file bytes only. Neither a replay nor an edited synthetic record can establish a real period of operation.

### Match each task to its usage

Use the same journal for both projects. Run this check once per project with Node 24, the locked workspace dependencies, a separate [v2 ledger capture](team-operator.md#stream-a-v2-capture) and a trusted description of that project. Keep a private copy of each worker's settled journal in a separate directory. Stop or drain workers and take immutable snapshots first. Use directories owned by the reviewer without group or other permissions and keep individual receipt files at mode 0600. Never send the live state directory to another service.

The trusted file contains exactly the fields below. Replace the illustrative values with the deployment identity and the fixed rates at admission. Use adjacent UTC windows covering **every** task, starting at or before the first creation and ending after the last finish. A ledger captured before the end of the second window is incomplete. Select a period with no unrelated traffic or policy changes.

```json
{
  "deploymentId": "evaluation",
  "organizationId": "org-a",
  "projectId": "project-a",
  "poolId": "dedicated-a",
  "image": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
  "isolation": "dedicated",
  "capacity": 1,
  "cpuSecondMicros": 10,
  "gibSecondMicros": 5,
  "from": "2026-10-01T00:00:00.000Z",
  "split": "2026-10-02T00:00:00.000Z",
  "to": "2026-10-03T01:00:00.000Z"
}
```

```sh
node scripts/audit-team-usage.mjs --hours 48 --samples "$private/team.jsonl" \
  --target "$private/project-a.json" --ledger "$private/project-a/ledger.ndjson" \
  --receipts "$private/worker-1" --receipts "$private/worker-2"
```

Use `--hours 72` for the hardware exercise. Pass `--receipts` once per snapshot, up to 256. The auditor opens only the file named by the SHA-256 of an attempt ID. Every worker attempt needs exactly one matching settled receipt with its original checksum. A queued cancellation can lack an attempt. Checksum validation detects accidental changes. Verify origin, clock discipline, worker identity and destruction evidence separately. Keep credentials and consumer identities out of the target file.

Use `--rehearsal` in place of hours for a short run. Only this mode accepts a comparison without worker snapshots. In that case `verifiedReceipts` stays zero, and legacy execution entries are allowed only if their entire acknowledgment-anchored intervals fit. Logs without the original server times cannot prove coverage. Do not fill in missing timestamps. Keep raw billing records, checkpoints and journals private.

The result binds the original inputs by digest and reports worker starts, matched receipts and two windows of units, CPU and memory micro-units, unsuccessful compute and cleaned successes. The receipt digest hashes the concatenated lowercase file digests in ascending order of run hash. Each task uses one CPU and 32 MiB. Execution is measured once per attempt, with the original component rounding. The split uses cumulative integer portions. Success belongs to the finish window. Queue and cleanup intervals can overlap execution.

Exit 1 names the failed stage. Investigate unmatched scopes, extra runs, unknown time, missing or duplicate meters, clock conflicts and inconsistent receipts against retained originals. Corrections require the original reversal chain. If a correction relies on evidence different from the worker receipt, keep it for separate operator review. Never rewrite the worker journal. The auditor counts excluded infrastructure and rejected entries separately. Use [the independent cost comparison](costs.md#stream-two-large-windows) for supplier attribution, financial records and inventory. This check cannot enable billing, hosting or production acceptance.

Use a private temporary directory with room for two disposable SQLite indexes. The [stream limits](costs.md#stream-two-large-windows) still apply. A worker run normally produces five postings. Size the period and admission rate before starting the exercise. Retain the original failure if the workload exceeds an export limit.

## Check an interruption

Keep the journal and its private `<out>.pending.json` sidecar in a caller-only directory. Before each POST the caller syncs the original key to a mode 0600 snapshot and syncs the directory after replacement. The snapshot holds at most 256 submissions and one cancellation per submission, scoped to the origin, ordered organizations, projects, credentials and authorization revisions. It contains no tokens or commands. Never export the sidecar or its temporary `.new` file.

A missing reply triggers receipt lookup and run reads within the original 70-second attempt. Unresolved activity, SIGINT or SIGTERM stops new admissions to both projects. Outstanding attempts and drain checks continue. Check `halted`, `loadMs` and the phase timestamps for lost coverage. An interrupted exercise fails even if usage clears.

After the caller exits, use the original target and the last published snapshot.

```sh
node scripts/recover-soak-team.mjs --target "$private/team.json" \
  --checkpoint "$private/team-short.jsonl.pending.json"
```

This GET-only check leaves the snapshot unchanged. It checks both scopes, the original submission and any cancellation receipts, terminal cleanup and both usage balances. Exit zero means cleanup was verified for the recorded work. The report always has `complete: false`. A crash before dispatch can leave a key with no visible receipt. Missing, denied or inconsistent evidence stays unresolved. Recheck after visibility returns or reconcile with the operator. Never replay a write, resume the load or fill the gap with a later sample.

## Interpret the measurements

Both callers share the hour boundaries. The dedicated profile and short rehearsal target 70% of their own concurrency rounded up and request full concurrency in the last five minutes. They use independent rate limits of one request start per 110 ms, including reads and recovery. Each hour begins with timeout and cancellation probes in each project. The timeout probe requests a three-second grant for `sleep 6`. A team grant includes startup, acknowledgement and the cleanup reserve. A one-second grant leaves at most 550 ms before that reserve. Only an acknowledged start followed by a measured, cleaned timeout counts. Other probes and regular jobs keep their twelve-second grant. The single-host timeout probe retains its one-second limit. The normal task mix continues across hours. The queue deadline is 30 seconds and the caller stops observing an individual attempt after 70 seconds.

- Compare `highWater` with `slots`. These measure requests in flight at the caller. Confirm actual running concurrency, placement and warm versus cold starts with separate worker telemetry. If request pacing limits the workload, lower the advertised capacity or arrange an independently measured load source.
- Reconcile every `submit`, `accepted` and `result` by project and sequence. A lost response permits only a receipt read and a lookup of the original run. A canceled request has its own operation ID. After a revision conflict the caller must observe a newer revision before another cancellation, up to three attempts. An unresolved result stops new submissions. Reconcile the original privately before starting a new exercise.
- Inspect the phase counts, `confirmedPerSecond` and p50/p95/p99 of admission, queue, execution and total observation times. Queue and execution intervals come from the control plane timestamps. A job canceled before dispatch contributes no execution measurement. A queue expiration cannot satisfy a runtime timeout. Check that admitted and cleaned totals match, both projects stay below 0.1% failed regular attempts, expected probes match, and no unknown usage or reservation remains at final drain.
- Retain the private journal even on nonzero exit. It omits commands, tokens, URLs and raw resource identifiers. Pseudonymous hashes can still identify known test resources. Never share it without review. The [single-host auditor](audit-soak.md) accepts a different record format.

The final count of distinct node identities cannot establish independent machines. The caller never changes deployment state to cause outages. Schedule node departure, control restart, database promotion and recovery through the [operator procedure](team-recovery.md) and keep actual timestamps, samples, cleanup and fencing evidence. Preserve the full error denominator, including any failed fault-window submissions. Review the failure windows separately. Even a successful scheduled exercise reports `productionVerified: false`. Revoke test accounts after reconciliation.

## Reproduce the protocol test

With a disposable loopback database configured in `SANDBOX_TEST_DATABASE_URL`, built SDK, frozen workspace dependencies and OpenSSL available, run the following command from the source root.

```sh
SANDBOX_TEAM_PROTOCOL=1 node --test scripts/soak-team.test.mjs
```

The test isolates a fresh schema, starts a real HTTPS control plane, uses a synthetic identity provider and three mutually authenticated test peers, injects a missing reply and checks submission counts directly against PostgreSQL. Test peers report fixed outcomes without running user commands. Browser acceptance, independent node operation and sustained load require separate evidence.

## Reproduce the Linux failure drill

Use a disposable Linux Docker host configured for [dedicated nodes](node.md). All three processes share one test trust domain, CPU architecture and local engine. They use independent identities and journals. Reserve the engine for these fixed synthetic commands. Start as an unprivileged account with Docker socket access. Use an already verified, locally loaded image, the built SDK, OpenSSL, a reviewed worker binary and matching PostgreSQL server tools. The caller and test TLS gateway listen on loopback only.

```sh
unset SANDBOX_TEST_DATABASE_URL
export SANDBOX_TEAM_LINUX=1
export SANDBOX_TEST_ARCH=arm64
export SANDBOX_NODE_BIN="$PWD/build/dedicated/sandbox-node"
export SANDBOX_TEST_IMAGE="$(docker image inspect --format '{{.Id}}' alpine:3.22)"
export SANDBOX_TEAM_PG_BIN="$(pg_config --bindir)"
node --test scripts/soak-team-linux.test.mjs
```

Select `amd64` and the matching worker and image on x86-64. To test an offline team package, set `SANDBOX_TEAM_CONTROL_BIN` to the absolute path of its `control` launcher. Otherwise the test runs the production TypeScript entry point. Optionally set `SANDBOX_TEAM_MEASUREMENTS` to a new absolute directory under a private parent for each run. Keep the caller's `team.jsonl`, the timeout samples in `probes.json`, both projects' aggregate comparisons in `usage.json` and any completed `recovery.json` together, including failed rehearsals. Review them before sharing. Keep credentials, private checkpoints, commands and node journals out of evidence bundles.

The drill starts two private PostgreSQL clusters in synchronous replication. It checks two pending admissions and budget holds on the standby, stops the original database immediately and promotes its peer. It checks the same identifiers after promotion. To exercise a disposable existing loopback database without promotion, omit `SANDBOX_TEAM_PG_BIN` and set `SANDBOX_TEST_DATABASE_URL` instead. This variant creates and drops a private schema. Never supply both options.

Both modes drop two committed replies, stop the control process for at least 13 seconds, restart it and run the 48-second exercise on Docker. The first worker exits after its timeout probe. A replacement must take work in that project. Before the next caller starts, the test stops the workers, matches the two captures against their local receipts and checks the project balances. Use matching worker and control builds with the observed start capability. A second caller is killed after two more committed submissions while the workers are stopped. Its private checkpoint must survive a read-only recovery pass after the workers return. The test joins scheduler start intents, job identities, local container IDs and cleanup receipts, verifies released reservations and checks the engine for leftovers. This covers process recovery on one machine with preloaded images. Independent machines, production identity, 48-hour capacity, an abrupt failure during execution, loss of a storage domain and commercial accounting require their own evidence.

### Read the three-second probe timings offline

After stopping the processes, the drill emits a `timeoutProbes` diagnostic on success or failure. It also tries to create `probes.json` once with mode 0600 when measurements are enabled. This snapshot uses the active fixture database and the final local receipts before teardown. It cannot change the test result. Keep the original failure and any partial evidence if collection fails.

Expect two probes per project when both callers reached admission. `project` and `worker` are zero-based fixture positions. Within a project, `probe` starts at 1 for the load caller and 2 identifies the interrupted caller. Each offer gets an `attempt` number within its probe. An unassigned run has a null attempt. Earlier offers retain their own times. Only the current attempt can inherit a start acknowledgement from the run. The snapshot keeps at most 16 rows and flags additional rows with `truncated`. A failed database read sets `unavailable`.

- Check the server clock first. `leaseMs` measures from start intent to lease expiry. Subtract `intentToStartMs` or `intentToCloseMs` from it to reproduce `startHeadroomMs` or `closeHeadroomMs`. For example, closing 2,940 ms into a 3,000 ms lease leaves 60 ms. The stale start and finish fields use the first matching scheduler history entry. Negative headroom means the event was recorded after expiry. Missing endpoints stay null.
- `state`, `cleanup` and `unknownDuration` describe the current run. `projectHeld` covers all reservations in that project. `acknowledged` requires both a job and a server start timestamp. A missing acknowledgement does not establish whether the worker tried to start.
- `local` contains only the matched journal phase and, when available, the outcome, measured `durationMs` and `cleanupMs`. An absent, unsafe or invalid receipt leaves `local` null. Preserve an unknown duration as null even when cleanup succeeded. Local cleanup can coexist with server recovery and a held budget. Neither the lease nor the server interval measures guest runtime.

Run `node --test scripts/soak-team-probes.test.mjs` with Node 24 for synthetic timing, redaction and failure checks without Docker or PostgreSQL.
