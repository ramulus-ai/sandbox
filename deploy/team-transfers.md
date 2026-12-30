<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Team transfer and recovery

An assigned data administrator can move an encrypted standalone [portable export](../api/archive.md) into a project recovery vault, capture an assigned volume through the project reader, download the original encrypted bytes, or restore a new stopped volume to one operator-selected standalone target. The vault has no scheduler attachment, writer lease, routing or production promotion interface. All responses describing a copy include `cutover: false`. A request to switch writers fails closed.

## Prepare an isolated deployment

1. Back up the database. Deploy `003_transfers.sql` alongside the existing migrations, then run `node apps/control-plane/src/main.ts migrate` with the [control-plane settings](../apps/control-plane/README.md). The runtime needs SELECT and INSERT on `cp_transfer_backups` and `cp_transfer_restores` and USAGE on the backup sequence, in addition to existing grants. Keep ownership, schema changes and retention authority separate from the runtime.
2. Provision a private vault on independent storage and an empty private scratch directory on an encrypted, quota-limited filesystem. Use absolute, non-overlapping directories with mode `0700`. Keep the verifier executable and parent directories under operator control. Use a standalone `sandboxd` binary supporting `-listen 127.0.0.1:0`, `-data`, `-key-file` and v1 volume import. The verifier needs loopback, filesystem and process access. It needs no Docker socket or job access. Run the service and its children under a process supervisor that stops the whole group on failure.
3. Supply the project's matching standalone recovery key as a separate private file of 64 hex characters. Each project needs its own key material, storage and target. Use a separately provisioned recovery deployment with the same key for explicit restore. Its private token file must authorize import into a new volume and readback of that volume and its operation. Never reuse a live source, a control endpoint or another project's target. Restrict ingress to the control plane. The target must remain quiescent through verification.
4. Set `SANDBOX_TRANSFERS_FILE` to an operator-owned JSON file. Use mode `0600` for configuration and credentials. Keep key and token files outside the vault and scratch directories. Files and directory roots must be regular files or directories of the indicated type with no symlink at the leaf. Use a canonical HTTPS origin without credentials, path or query. HTTP is accepted only for an explicit `127.0.0.1` port on a trusted local machine.

```json
{
  "sandboxd": "/opt/sandbox/bin/sandboxd",
  "projects": [
    {
      "projectId": "design",
      "vault": "/srv/recovery/design",
      "scratch": "/srv/verification/design",
      "keyFile": "/run/secrets/design-recovery",
      "target": {
        "id": "recovery-east",
        "origin": "https://recovery-east.example",
        "tokenFile": "/run/secrets/design-restore"
      }
    }
  ]
}
```

Omit `target` for manual export and import only. Configure the existing project reader through `SANDBOX_READERS_FILE` to enable capture. The reader must authorize exports of the assigned volumes. Source and target origins are fixed by deployment and redirects are refused. Restart after changing configuration. A missing project vault returns HTTP 503. Malformed private configuration prevents startup. A changed vault or scratch directory identity blocks transfers until the operator checks the mount and restarts.

The transfer limit is 16 MiB **including archive framing**, two simultaneous transfers per control-plane process, and 30 seconds per transfer. The HTTP server also has a request receive timeout. Set ingress body and connection limits accordingly. Enforce per-project storage quotas at the filesystem, reserve scratch capacity for concurrent verifications and monitor available space and inodes. Disable response buffering on the ingress and suppress request bodies, cookies, credential headers, operation keys, query strings and PostgreSQL bind values in diagnostics.

## Use the project API

Use the current project selection and one of its `backupIds`. Each request requires an active human `data-admin` assignment for that exact volume and authentication within five minutes. A project administrator or developer assignment alone grants no transfer access. Reauthenticate on `reauthentication_required`. All writes use the same-origin session, `Origin`, `X-CSRF-Token` and an original `Idempotency-Key`. Use JSON except for the binary upload. The project in the path must agree with any project header. The transfer payload cannot supply a destination URL, storage path, recovery key or target token.

All paths below are relative to `/v2/projects/{projectId}/transfers/{volumeId}`.

| Request | Input | Result |
| --- | --- | --- |
| GET base | Optional `cursor` and `limit` from 1 through 100 | Newest first, `items`, optional `nextCursor`, `maxBytes`, `canCapture`, optional `targetId` and `cutover` |
| PUT base | Raw `application/octet-stream` portable export | 201 with backup metadata and operation ID |
| POST `/capture` | `{}` | 201 after reading the project's authorized Go export and verifying it |
| POST `/{backupId}/export` | `{}` | Encrypted attachment and `X-Sandbox-SHA256` |
| POST `/{backupId}/restore` | `{"targetId":"recovery-east","name":"design-dr","sha256":"…"}` with the exact listed digest | 201 with `restoredVolumeId`, name, target, digest, backup and operation IDs after verification |
| POST `/{backupId}/cutover` | `{}` | 409 `writer_unavailable` for an authorized known backup |

A backup has `backupId`, `volumeId`, `source` (`upload` or `capture`), `format` (`RSVOL001`), `size`, `sha256`, `createdAt`, `verified` and `cutover`. Verification records the successful import at admission. Every subsequent download and restore checks the actual ciphertext against the recorded size and digest. Restore additionally confirms the target's successful `volume.import` operation and reads the new stopped volume back by ID. During long transfers the service rechecks session, grants and authorization version. Losing access interrupts delivery and hides the corresponding operation receipts.

## Recovery procedure

1. Freeze writers at the source, drain work and prepare an application-consistent copy. Use `GET /v1/volumes/{id}/export` for standalone input. Stored snapshot objects are bound to their original snapshot IDs. Restore one to an isolated volume and export that volume before transfer. Preserve the original source, key and an independent copy until reconciliation finishes.
2. Upload the encrypted export to the explicitly assigned team slot, or capture a configured team volume. Compare byte counts and SHA-256 digests. An uploaded portable archive carries no trusted project or volume provenance. The assignment selects its destination. Independently verify the source inventory and expected application data.
3. For manual recovery, save the attachment privately, compare its digest and post its unchanged bytes to `/v1/volumes/import?name=...` on a standalone daemon with the matching key and an original request key. For managed recovery, confirm the listed target ID, backup digest and new name, then call `/restore`. Both paths allocate a separate volume. Test files, permissions and application invariants before considering any operational switch.
4. Preserve the original request key, payload and result in the authorized client. The control service writes restore admission and audit intent before the external request. After a lost reply, check `/v2/projects/{projectId}/operations/by-key/{key}` under the original session. A running receipt or HTTP 503 `unknown_outcome` requires reconciliation. Retry with the identical key, target, digest and name. This reuses the same downstream key for that actor and backup, including after reauthentication. An unresolved request must be reconciled before changing target identity, credentials or deployment. Keep the target's operation history intact. A changed request with a reused key can return 409.
5. On integrity failure, target rejection or missing storage, leave writers fenced, preserve evidence, verify the configured key and investigate using the project audit trail. Keep the authoritative source intact. The service never transfers organization membership, user sessions, device credentials or writer ownership. Reissue authorized access separately. Keep audit and usage records under the team retention policy.

The verifier imports into a fresh disposable Go data directory and removes it after stopping the child. Only encrypted bytes are published to a generated, non-replacing, read-only file. PostgreSQL stores metadata, receipts and audit records. Database triggers reject changes to existing backup and restore facts. File permissions alone cannot protect against a storage administrator. Use independent immutable retention for that threat model. After a crash, stop outstanding verifiers and reconcile private staging directories and unreferenced ciphertext against committed backup IDs before disposal. Retain any object involved in an uncertain commit.

## Verify

With workspace dependencies installed, use a disposable local PostgreSQL database and a trusted built daemon. The test creates a unique schema, private temporary directories and fresh loopback daemons. It exercises real Go export, verification and import with synthetic data and signed test identities.

```sh
SANDBOX_TEST_DATABASE_URL="$TEST_DATABASE_URL" SANDBOXD_TEST_BIN="$TEST_DAEMON" \
  pnpm --filter @sandbox/control-plane exec vitest run test/transfers.test.ts
```
