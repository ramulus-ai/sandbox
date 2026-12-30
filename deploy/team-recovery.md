<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Team control-plane recovery

A database promotion makes one PostgreSQL server writable. Keep ingress, node claims, background sweeps and storage grants closed until the replacement has reconciled identity, execution and storage state. The [control plane](../apps/control-plane/README.md) and the [scheduler](../packages/control/README.md) share a transaction boundary. Restore them together.

## Rehearse on an isolated host

Run the [rehearsal CLI](../apps/control-plane/test/rehearse-recovery.ts) from the repository root with the locked workspace dependencies installed. Use Node 24, OpenSSL with the `req` and `x509` commands, and matching PostgreSQL `initdb` and `postgres` binaries with streaming replication support. The CLI was exercised on PostgreSQL 19. Use a non-root account, a private local filesystem with space for five small data directories and WAL, and a POSIX environment with `cp` and `mv`. Set `SCRATCH` to an existing absolute directory and `PGBIN` to the absolute PostgreSQL binary directory.

```sh
(
  set -eu
  umask 077
  evidence=$(mktemp -d "${SCRATCH:?}/team-drill.XXXXXXXX")
  printf 'Evidence directory %s\n' "$evidence"
  TMPDIR="$evidence" node apps/control-plane/test/rehearse-recovery.ts \
    "$evidence" "${PGBIN:?}" > "$evidence/recovery.jsonl"
  cat "$evidence/recovery.jsonl"
)
```

The command accepts only the two directories. It ignores database connection settings, generates disposable credentials and uses ephemeral ports on `127.0.0.1`. PostgreSQL uses SCRAM authentication with Unix sockets disabled. The command starts and stops its own child processes. It needs no existing database, identity provider, container engine, service manager or production configuration. It runs independently of the default Vitest suite.

Keep the JSON lines, exit status, UTC start and end times, source revision or checksums, and tool versions with the review record. Require exit status zero and a final `complete` event with `cleanup: true`. A partial file records an incomplete run. If shutdown cannot be confirmed, keep the reported private directory isolated. Verify process ownership and the exact child data directory before stopping any orphan. Remove only that rehearsal's temporary files once all children have exited. Treat leftover keys, WAL and raw server logs as private.

## What the checks establish

1. **Physical replication.** A complete offline copy of a newly initialized cluster seeds both servers. The primary waits for a synchronous streaming standby with `remote_apply`. The standby rejects writes. Migrations are archived on timeline 1 before the application workload starts. The standby receives the workload over the replication connection.
2. **Work in flight.** A fixture OIDC login provisions service credentials through Hono. One authorized submission has a committed start intent, a running report and a volume head. Another submission remains queued. A previously usable credential is revoked. The standby must show both runs before the fault.
3. **Failover.** The CLI compares the primary flush position with standby replay, requests immediate primary shutdown with `SIGQUIT`, confirms process exit, then promotes the standby. Timeline 2 must cover the recorded position. A fresh control-plane instance verifies both receipts by operation ID and key, the linked scheduler receipts, audit rows and pending deliveries. Replays with identical input recover the original response. A changed body conflicts. A different principal cannot retrieve the receipt, and the revoked credential stays denied.
4. **Reconciliation.** The pool freezes while the old lease is still unexpired. A returning node reports over the real mutually authenticated TLS transport. Stale renewals, duplicate grants, stale publications, missing fence evidence, premature rejoin and premature thaw must fail. Only a verified never-started decision can return the waiting run to the queue. The interrupted run stays unbilled with an unknown duration and its reservation held.
5. **Point-in-time restore.** The promoted writer records a named restore point, writes a later marker and archives WAL. After that writer exits, a third server replays the archive from the original offline base. Recovery must stop at the named point on timeline 2, fork timeline 3 and exclude the later marker. The CLI repeats the authorization and reconciliation checks, rejects an obsolete storage floor, resumes the queued task, and grants a new task on the formerly occupied volume. It verifies three distinct start intents, zero open attempts, the replacement head and remaining usage holds.
6. **Audit retention.** A separate PostgreSQL process keeps its own archive through both writer transitions. After taking the restore point, the worker delivers the outstanding queue before stopping the promoted writer. The restored database replays all previously acknowledged events. The test compares every retained record, verifies exact ID coverage and an empty queue, and checks that the delivery login cannot read record bodies, update, delete or truncate. The processes still share a physical host.

The CLI uses in-process Hono requests, a local signing fixture and synthetic node reports, inventory, cleanup and storage acknowledgements. It runs no tenant commands. The PostgreSQL processes, streaming connection, immediate shutdown, promotion, archived WAL restore, scheduler transactions and mTLS requests are real. The archive check uses the [receipt view and restricted grants](../apps/control-plane/README.md#audit-archive-and-testing). The test covers the authoritative database pointer and generation checks. It cannot establish that a storage provider has detached an old host or that an external runtime started a workload exactly once.

The timing fields measure local elapsed milliseconds. `crashToPromotionMs` covers the shutdown request through promotion checks. `failoverThroughReconcileMs` also includes the replay check and application reconciliation. `restoreToReadyMs` begins with the new restore directory and ends after timeline and marker verification. `restoreThroughChecksMs` includes the post-restore scenario. These intervals omit outage detection, independent backup retrieval, key recovery, volume validation and real workload execution. Record full-service recovery time and the age of the last jointly verified recovery point separately.

## Recorded local rehearsal

On December 29, 2026, a single macOS ARM64 run used Node 24.21.0, PostgreSQL 19.0 and OpenSSL 4.1.0. It ran from 07:01:00 to 07:01:16 UTC on one machine with one synthetic node identity. The CLI exited successfully and removed the disposable clusters.

| Observation | Measured result |
| --- | --- |
| Last primary flush and standby replay at promotion | Both `0/0200AF28` |
| Immediate shutdown through timeline 2 promotion | 181 ms |
| Replay check through reconciliation on the promoted writer | 833 ms |
| Archived target and replay on timeline 3 | Both `0/02014F38`, later marker absent |
| Fresh restore through database checks | 2,552 ms |
| Fresh restore through application checks | 3,209 ms |

Both original submission receipts and queue entries were accounted for after each transition. The freeze preceded lease expiry. The returning node received a stop order. Stale completion and publication attempts failed, and the revoked credential remained unusable. The final database contained three distinct start intents, no open attempts and one unknown duration. The measurements describe this fixture only.

## Recover a deployed team

Use the approved infrastructure and storage controls for the deployment. The rehearsal CLI cannot target a deployed database.

1. **Isolate the former writer.** Stop new mutations and dispatch. Disable old routing and independently fence the old primary against writes and automatic restart. Record the timeline, last confirmed commit position, outstanding operations and independent node and storage inventories. A network timeout alone cannot establish isolation.
2. **Choose a consistent point.** Verify the cluster identity, schema revision, WAL continuity and replay position against the protected backup manifest and volume snapshot generations. Check keys and restore into a separate, restricted environment. If a synchronized standby is suitable, promote it only after confirming the former writer is isolated. Preserve the old data for investigation.
3. **Freeze every affected pool.** With external traffic still closed, commit `SchedulerTx.freeze(poolId, true, evidence)` for each pool through the trusted operator path. Compare restored credentials and membership with current revocations. Invalidate uncertain identities. Match operation keys and receipts to the original principal, project, request and scheduler intent. Compare audit delivery and usage against independent records. Account for operations missing from the database. Keep unresolved effects under review without replaying them.
4. **Establish a single writer per volume.** Obtain independent storage revocation or verified power-off and unmount evidence. Check the project, volume, attempt and generation before recording `fence`. For a durable start intent, use `resolve` only with cleanup evidence. Preserve unknown durations for later measurement. For a restored row without a start intent, use `reconcileRestore` with the verified inventory and external revoked-through generation. Allow requeue only when the independent record establishes that execution never began. Leave uncertain runs in recovery.
5. **Reopen in stages.** Verify fresh empty node inventories and storage heads before `rejoin`. Check that an old grant can no longer publish, that pending deliveries are accounted for and that resource reservations reconcile. Commit `freeze(poolId, false, evidence)` only when these checks pass. Admit one controlled task, verify its files, receipt and usage, then expand traffic. Rebuild redundant replication from the accepted writer before declaring protection restored. Never restart the former primary as an independent writer.

For M4 review, supplement this local exercise with independent storage and runtime evidence, recovery of current revocations, a representative data set, multiple fault timings, and the sustained multi-node workload. Report any unverified interval or missing external acknowledgement explicitly.
