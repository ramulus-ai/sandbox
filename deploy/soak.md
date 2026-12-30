<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Synthetic load exercises

Use Node 24 on a dedicated Unix caller with the frozen workspace dependencies installed. Reserve an idle, disposable test service with no other clients or real data. Measure sustainable concurrency first and configure that limit on the service. Allow room for retained job history, receipts and local logs. Check free space and inodes throughout the run.

## Start with a rehearsal

Build the public SDK with `pnpm --filter @sandbox/sdk... build`. In a private directory outside the checkout, prepare `target.json` and a separate test-only admin token file. Both must be caller-owned regular files with mode 0600 or 0400, without links. Keep credentials out of arguments, logs and source control. Set `private` to that directory. Example target for a local test service

```json
{
  "synthetic": true,
  "baseUrl": "http://127.0.0.1:7460",
  "capacity": 2,
  "image": "alpine:3.22",
  "tokenFile": "admin.token"
}
```

Use a canonical HTTPS origin or numeric HTTP loopback. Match the exact image reported by the service, preferably pinned by digest. The runner must be ready with network disabled, no volume scope, 1–128 matching slots, at least 32 MiB per job and a timeout limit of at least 12 seconds. Admin access is needed to observe usage. The opt-in asserts isolation. The caller cannot independently prove it.

```sh
node scripts/soak.mjs --allow-synthetic --target "$private/target.json" \
  --out "$private/rehearsal.jsonl" --seconds 30
```

Choose a new output path every time. Rehearsals accept 15–900 seconds followed by 15 seconds for drain. For a scheduled exercise replace `--seconds 30` with exactly one of `--hours 24`, `--hours 48` or `--hours 72`. Allow ten additional minutes for drain.

## Load and observations

The 24 and 48 hour profiles target 70% of capacity rounded up, then full capacity for the last five minutes each hour. The 72 hour profile targets capacity throughout. Rehearsals compress the cycle with at least five seconds at peak. These are outstanding request limits. Check sampled occupancy to assess actual load. Each peak starts with six-second holds and one extra submission after a full usage sample. Only HTTP 429 with `concurrency_limit` counts as the expected rejection.

Every 20 regular submissions include 12 short exits, five temporary file round trips, two four-second sleeps and one intentional exit 7. Timeout and cancellation of the caller's own job are separate hourly cases. Jobs use fixed arguments and no persistent volumes. There is no fault injection. Control reads have five seconds and job attempts have 45 seconds. An uncertain start permits read-only receipt recovery. Unresolved jobs stop the run without replay. On interruption or an incomplete record, reconcile service history privately before starting a fresh run.

The caller exclusively creates a 0600 append-only JSONL file and syncs control, result and summary records. Keep it private. The journal omits credentials, idempotency keys, endpoints, raw job IDs, commands and output. Inspect submission, acceptance, result and control rows alongside phase counts, throughput and p50/p95/p99 admission and elapsed milliseconds. Service duration uses server timestamps. Expected failures, rejections, cleanup backlog, backup health and unknown outcomes have separate fields. A nonzero exit or missing successful end row requires investigation. A successful end checks sampled occupancy, hourly rejection, a valid-job failure fraction below 0.1%, controls and final reported cleanup. Reconcile residual resources independently.

## Recover an interrupted caller

Keep the journal on local storage in a caller-only directory. After preflight the driver creates `<out>.pending.json` with mode 0600. It saves each start and cancellation key before dispatch, syncs the file and syncs the directory after replacement. A storage failure blocks dispatch. Allow for these writes when measuring caller throughput. The file holds at most one entry per slot plus the excess probe. Keep it and any interrupted `.new` file private and out of evidence bundles.

After the caller stops, use the published file beside the original journal. Use the same synthetic target, administrator token and SDK build. The reader checks the origin, credential, authorization revision when present, isolation, image and capacity before looking up keys.

```sh
node scripts/recover-soak.mjs --target "$private/target.json" \
  --checkpoint "$private/rehearsal.jsonl.pending.json"
```

This GET-only check leaves both files unchanged. It matches the original receipts to each job, checks terminal cleanup and reads current usage. Exit zero requires every entry resolved, no running jobs and no pending cleanup. A successful cancellation receipt confirms the request even if the job finished first. Match the report's `run` to the first journal row and its sequence numbers to the original submissions. The report always sets `complete` and `qualifying` to false.

Exit 1 requires investigation. A crash before dispatch can leave a key without a receipt. Missing receipts, scope changes and conflicting results remain unverified. Retry the read after service visibility returns or reconcile privately with the operator. Never promote a temporary file, replay a mutation, resume the interrupted run or splice recovery into the journal. Older journals without a pending file require manual reconciliation.

## Live checkpoint observations

The driver observes [operator usage](../api/README.md#device-access-and-operations) without starting checkpoints. Paused admission records `blocked` at preflight or stops submissions during load. Either fails the exercise. Other conditions can also pause admission.

`ready`, `blocked` and `control` rows report `checkpointPhase` (`draining` or `copying`) and `lastCheckpointFailed` when available. `checkpointPointAgeSeconds` measures whole seconds from the latest verified service capture to the caller's sample. A failed copy preserves that point. Volume snapshots never advance it. Missing, invalid or future points give `null`. Check both clocks before interpreting age.

`checkpointCount` includes failed attempts (`checkpointErrors`). `checkpointTotalUs` and `checkpointMaxUs` give cumulative and longest durations in microseconds for this process. Older servers and processes with no checkpoint requests may omit these fields.

`checkpointDelta` gives changes in `count`, `errors` and `totalUs` between consecutive complete samples. The first sample, gaps and resets give `null`. A changed startup duration or a drop in API count or checkpoint counters sets `checkpointReset`. Some restarts can go undetected.

The `end` row reports the last observed checkpoint state, detected resets (`checkpointResets`) and a delta from preflight only for an uninterrupted series.

A reported last failure or an increase in the error counter sets `checkpointFailureObserved` and prevents a successful run even if a later copy succeeds. Historical errors alone do not fail a run.

On `phase` and `end` rows, `checkpointBusy` counts job starts refused with HTTP 429 `checkpoint_busy` and no receipt. These starts remain in `rejected`. Each refused normal job still counts toward both valid attempts and failures. Only the excess probe's HTTP 429 `concurrency_limit` satisfies the capacity check.

## Evidence boundaries

Record revision, binary and image digests, caller versions, environment, capacity basis, data generation, times, journal location, operator actions, faults, failures, omissions, rollback and reviewer separately. Obtain queue and cold/warm startup timings from service instrumentation. Check backup lag and recovery separately. Short rehearsals cannot establish sustained throughput or reliability.

This caller targets one compatible endpoint. The 48 hour exercise additionally needs three nodes, two organizations, node departure, control restart and database failover. The 72 hour exercise needs cross-domain capacity evidence, two settlement replays and source reconciliation. Arrange and record those checks separately. A service reporting an unavailable runner fails preflight.

Run `node --test scripts/soak.test.mjs` for fast checks. With the SDK built, `SANDBOX_SOAK_PROTOCOL=1 node --test scripts/soak.test.mjs` also exercises a synthetic loopback server without executing jobs.

## Validate the peak

A usage response can arrive after the jobs it counted have already finished. The caller first fills the peak with acknowledged six-second holds. It checks that the same set is still active after the usage read. A read taking more than 250 ms needs a second full observation with unchanged holds. There must be enough time left for at least another read interval or round trip. The caller can replace expired holds before probing. Missing a probe within 12 seconds or before the peak ends fails the exercise. An admitted excess job immediately stops new submissions.

Inspect `holdAttempts`, `probeRefreshes`, `probeExpirations`, `probeTimedOut` and `probeSample`. The sample records the oldest hold age, read age and whether a previous full read was confirmed. The `started` event sets the schedule origin after preflight. Use the [offline auditor](audit-soak.md) to reconstruct single-host samples. For two organizations, use the [dedicated or hardware project queue exercise](soak-team.md) and its [offline auditor](soak-team.md#reconcile-the-team-journal-offline).
