<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Run Sandbox on one Linux machine

From the standalone source directory containing `go.mod`, run as an ordinary user with a preloaded `alpine:3.22` image.

```sh
./scripts/quickstart.sh
```

If the image is missing and you authorize a registry download, use `./scripts/quickstart.sh --pull` instead. For an offline host, load a trusted image archive with `docker load -i alpine.tar` first. The installer skips the pull when it can inspect the local tag.

The script builds and installs both programs, starts a private loopback listener on a free port, runs the disposable demo and prints the report. Look for `exit 0`, `cleanup confirmed` and these lines in `./build-report.txt`.

```text
Ramulus Sandbox build report
Built index.html (25 bytes)
Title check passed
```

The demo server stops automatically. Choose a different new file with `--out "$HOME/first-build.txt"`. Quickstart refuses an existing report, installation or data directory. Keep any state created before an interruption. Follow the restart steps below and use `sandbox operation by-key KEY` or `sandbox job wait JOB_ID` to check an uncertain result before submitting another job.

## Prerequisites and trust

- The reference setup is Ubuntu 26.04 ARM64 with Docker Engine 29. Use one dedicated host or VM per trust domain. Access to the local Docker socket grants extensive host privileges. Run Sandbox with a non-root UID and primary GID. Keep the listener on loopback.
- Use Bash and standard Ubuntu command-line tools including `timeout`. Source builds require Go 1.25 or later. With a preloaded image, the server runs without an account, external Go modules, a database service or registry access.
- Select a local Unix-socket Docker context. The runner requires Linux, seccomp and working CPU, memory, swap and PID limits. Rootless Docker and user namespace remapping are unsupported. Use a trusted image without declared volumes. In production, record and pin the verified image digest with `-image`.
- Keep at least 1 GiB free on each filesystem holding the installation and user data. This is a startup check. Budget separately for Docker storage, the Go cache, working files, results and backups. Enforce filesystem quotas where needed. The runner checks logical volume limits at job boundaries. Workspace paths must be free of symlinks, commas and quotes.

## Install a binary bundle

Build from a clean checkout of the revision you intend to share. The daemon embeds source files and web assets at compile time and serves them publicly. Untracked files matching the embed patterns can be included. Keep local data, credentials and drafts outside the build tree.

For team services and execution workers, follow the [node and team package verification procedure](provenance.md#node-and-team-releases).

On a build machine with Go, run `./scripts/bundle.sh arm64 sandbox-linux-arm64.tar.gz` or substitute `amd64` and the corresponding filename. The package includes the source, checksums and both Linux executables. It excludes the Docker image. Use `sandboxd -source >source.tar.gz` to recover the matching source without starting the service.

On the target, authenticate the package and verify its checksum through a channel you trust. Extract into an empty directory, enter `sandbox/` and use `./scripts/quickstart.sh --prebuilt` with a preloaded image. Add `--pull` to allow the image download. Use `./scripts/install.sh --prebuilt` to install without the demo. The internal checksums detect accidental damage. They cannot establish who supplied the bundle.

## Build and verify offline

These commands use only this source tree. Run them from its root, or use the scripts by path. Make is optional. Go uses the installed toolchain with module downloads, workspace discovery and cgo disabled. Installation uses its own filesystem for build scratch by default and honors explicit `TMPDIR` and `GOTMPDIR`.

| Command | What it does |
| --- | --- |
| `make build` | Runs `./scripts/build.sh` and writes `bin/sandbox` and `bin/sandboxd`. An optional directory argument to the script changes the build output. |
| `make verify` | Runs `./scripts/verify.sh` for shell syntax, Go formatting, vet, uncached tests, an isolated build and a real CLI recovery rehearsal. Requires local loopback sockets. |
| `make rehearse` | Builds both programs and runs just the recovery rehearsal described below. |
| `make verify-web` | Runs the optional web client tests with Node.js 24 and its built-in test runner. |
| `make conformance` | Runs `./scripts/verify.sh --linux` on a dedicated Linux Docker host with cgroup v2 and the preloaded image. |
| `make install` | Runs `./scripts/install.sh` to install the two binaries without starting the server or creating credentials. |

For local CI, record the source revision, Go version, platform, image ID and command output. The default check clears inherited Sandbox credentials and `SANDBOXD_TEST_BIN`. Only the Linux check sets `SANDBOXD_TEST_BIN` to the freshly built absolute server path for an uncached `go test` of `./conformance`. This creates real containers, interrupts a test daemon and checks cleanup and recovery. Use a Docker-visible, executable temporary directory. An offline pass leaves live conformance untested.

## Restart or diagnose

Run these commands in a terminal to start the server. Stop with **Ctrl-C** after draining active jobs.

```sh
bin="$HOME/.local/lib/ramulus-sandbox"
"$bin/sandboxd" -listen 127.0.0.1:7460
```

In another terminal, point the CLI at this instance. Keep the private data directory at mode `0700` and its token and key files at `0600`. Never paste credentials into commands, logs or job inputs.

```sh
export PATH="$HOME/.local/lib/ramulus-sandbox:$PATH"
data="$HOME/.local/share/ramulus-sandbox"
unset SANDBOX_TOKEN
export SANDBOX_URL=http://127.0.0.1:7460
export SANDBOX_TOKEN_FILE="$data/admin.token"
sandbox health
sandbox info
sandbox job list
```

`sandboxd -check -image alpine:3.22` diagnoses the engine and image without starting a server. Installation requires it to pass. The server can start during a Docker outage. Health checks storage availability, while `sandbox info` reports runner readiness separately. Use available stopped volumes for file reads and exports. Volumes awaiting cleanup stay fenced. After fixing Docker, check the original operation and job and confirm cleanup.

The server shares one in-flight readiness check across callers. If a three-second check expires, it repeats the read-only checks once. A second timeout, missing image or unsupported isolation settings leave the runner unavailable. A timeout is logged without CLI output or credentials. Repeated timeouts warrant checking local Docker latency and host load. Job submission is never replayed by this check.

## Optional systemd user service

Stop the foreground process first. For the default installation, run the following from the source root. The example refuses to replace an existing unit.

```sh
(
    set -euC
    units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$units"
    unit="$units/ramulus-sandbox.service"
    test ! -L "$unit"
    cat deploy/ramulus-sandbox.service > "$unit"
    systemctl --user daemon-reload
    systemctl --user enable --now ramulus-sandbox.service
    systemctl --user status ramulus-sandbox.service
)
```

Confirm `sandbox health` and `sandbox info` in the CLI terminal. The user manager needs access to the same Docker CLI, socket and image. Inspect failures with `journalctl --user -u ramulus-sandbox.service -n 50`. Use `systemctl --user stop ramulus-sandbox.service` to stop it or `systemctl --user disable --now ramulus-sandbox.service` to also disable startup. User services follow the lifetime of the user manager.

## Back up and rehearse a restore

For a verified binary bundle, run the checks below from the extracted `sandbox/` directory. Leave both executables in place. Source-only commands such as `make rehearse` rebuild them and can replace the verified files. Keep source builds in a separate checkout.

```bash
(
    set -eu
    (cd bin && sha256sum -c SHA256SUMS)
    ./scripts/rehearse.sh ./bin
    ./scripts/rehearse-state.sh ./bin
    (cd bin && sha256sum -c SHA256SUMS)
)
```

On a source host, run `make rehearse` and then `./scripts/rehearse-state.sh ./bin`. The second check covers full-service and single-volume recovery. The first starts an isolated daemon, saves a binary draft, takes an encrypted snapshot and export, issues and revokes a scoped device credential, and checks for HTTP 401 after restart. It then opens fresh state with a separate copy of the recovery key, imports the export and restores the snapshot into distinct new volumes. Both downloads must match the draft byte for byte. The script removes its private test directories on exit. Repeat on a second machine with real backup media to test disaster recovery.

By default, manual snapshots live under `$data/snapshots` on the same disk. Automatic backups are off. Before keeping valuable work, provision an independent private backup directory outside the data tree. Check the mount before each start. To enable automatic snapshots, add the following arguments to the foreground invocation or the service's `ExecStart`, substituting the mounted directory.

```text
-backup-dir /mnt/sandbox-backups -backup-interval 5m -retain 4
```

When enabling the external directory, stop the service and copy existing snapshots with their original names first. Once configured, **keep passing `-backup-dir` on every restart**. Preserve the directory's hidden `.sandbox-backup-id` marker when copying or moving backups. Keep the previous copy and reload systemd after editing the unit.

Check `sandbox usage` for mount status, pending changes and backup errors. Use `sandbox volume list` and `sandbox snapshot list` to confirm the last successful backup. Busy volumes can delay backups. Retention applies to automatic snapshots only.

1. Pause writers, wait for jobs to finish or cancel them and verify cleanup. In the configured CLI terminal, choose an actual volume ID and a private, empty export directory on independent storage. Choose an existing regular file for comparison.

   ```sh
   sandbox volume stop "$volume"
   sandbox file list "$volume"
   sandbox file get "$volume" "$file" --out "$export_dir/before"
   sandbox snapshot create "$volume"
   sandbox volume export "$volume" --out "$export_dir/workspace.backup"
   (cd "$export_dir" && sha256sum workspace.backup)
   ```

2. Record the snapshot ID, volume ID, export checksum and recovery time separately. Store the recovery key from `$data/recovery.key` or the configured `-key-file` in independent protected custody. Loss of that key makes encrypted backups unusable. Protect the plaintext comparison file too.
3. On an isolated replacement with the same binaries, stage a verified copy of the export and snapshot files and recover the private key separately. Use an empty data directory and a private copy of the snapshot directory. Start a fresh instance in the foreground.

   ```sh
   sandboxd -listen 127.0.0.1:7461 -data "$fresh" -key-file "$key_file" -backup-dir "$snapshot_copy"
   ```

4. In a second terminal set the same path variables and authenticate with the **new** admin token. Verify the export checksum before importing. Record the two new stopped volume IDs and use them for the downloads.

   ```sh
   unset SANDBOX_TOKEN
   export SANDBOX_URL=http://127.0.0.1:7461 SANDBOX_TOKEN_FILE="$fresh/admin.token"
   sandbox volume import imported "$export_dir/workspace.backup"
   sandbox snapshot restore "$snapshot_id" restored
   sandbox file get "$import_id" "$file" --out "$export_dir/from-export"
   sandbox file get "$restore_id" "$file" --out "$export_dir/from-snapshot"
   cmp "$export_dir/before" "$export_dir/from-export"
   cmp "$export_dir/before" "$export_dir/from-snapshot"
   ```

5. Verify the remaining files and application reads before cutover. Volume archives carry files. For account state, job results, receipts and revocations, keep a consistent protected copy of the entire stopped server state. Reconcile the latest revocations or reauthorize devices on the fresh server. Fence the old writer before reopening access. Keep the old volumes until the rollback window closes.

## Upgrade and roll back

For prebuilt releases, authenticate both the previous and candidate archives, including their provenance, and unpack them separately. Run [both recovery checks](#back-up-and-rehearse-a-restore) in the candidate directory. Exercise the following cutover on synthetic data before touching the live host. Set `previous` to the previous extracted `sandbox/` directory.

```bash
./scripts/rehearse-upgrade.sh "$previous/bin" --install
```

This tests the candidate installer in a temporary home on Linux with a local Docker engine and a preloaded image. It checks the file, receipt and revoked device on both sides of an upgrade, writes a candidate-only edit, and rolls back to the original stopped state. The default mode without `--install` stages copies directly and omits installer and Docker checks. Both modes require executable pairs built for the host and verify them before and after the drill. Also test a representative isolated copy of your real state. For source installations, run `make verify` on the separate build host and preserve the resulting pair and source.

1. Record the active binaries, image digest, unit, flags, source and backup generation. Stop new requests, drain jobs, verify cleanup and stop the service. Confirm no other writer remains.
2. Preserve a verified offline copy of the **whole** data directory, external snapshots, unit and any external key at this cutover. Preserve ownership and permissions. Encrypt state at rest and keep access to keys separate. Do not copy a live state file on its own.
3. Move the existing installation directory to a new private sibling on the same filesystem. From a verified bundle, install exactly that pair and check its identity before starting. Run these commands only after preserving the old installation and stopped state. For a source installation use `./scripts/install.sh` in the verified source checkout with Go available.

   ```bash
   (
       set -eu
       (cd bin && sha256sum -c SHA256SUMS)
       ./scripts/install.sh --prebuilt
       for program in sandbox sandboxd; do
           cmp "bin/$program" "$HOME/.local/lib/ramulus-sandbox/$program"
       done
   )
   ```

   On any error, keep the service stopped. Once both files match, start the service under restricted access. Check health, runner, backup status, files, revocations and a disposable demo before allowing writes.
4. On failure stop the candidate. Preserve its binaries and any changed state separately. Put the previous installation, unit and image back. For a prebuilt installation, compare both executables against the authenticated previous bundle with the same `cmp` loop before restarting. If the candidate opened state, restore the matching pre-upgrade generation into empty paths before starting the old binary. Reconcile any newer writes and revocations first. Never merge directory trees or run both writers. Reload systemd, restart and repeat the checks before switching access back.

## Opt-in protected storage on one trusted Linux machine

Use a separate, dedicated Linux VM for each trust domain. The default installation retains its existing volume layout and logical limits. The following mode also requires operator-provisioned filesystem bounds. It neither formats disks nor configures Docker, NFS, permissions or backup retention on the storage server. Only claim a capacity or recovery objective after measuring it on the actual installation.

### Provision and check before first start

1. Prepare a new private state directory and its `volumes` and `spool` subdirectories. Use absolute, symlink-free paths. The service account must own private directories at mode `0700` and secret files at `0600`. Keep state, staging and Docker storage off the workspace disks. Allow for growing receipts, job reports, two state copies and recovery staging.
2. Under `volumes`, provide one **distinct ext4 filesystem per slot**, mounted at `slot-0001`, `slot-0002` and so on. The slot count is `-volumes` plus `-concurrent`. For two persistent volumes and one concurrent job, provide three mounts. The service UID owns each mounted root at `0700`. A new slot must be empty except for an optional `lost+found` directory. Keep underlying mountpoints unwritable by the service account. Avoid overcommitted thin storage and nested or shared mounts. Do not remount or resize a live slot.
3. Each filesystem must report positive total block capacity no larger than `-volume-bytes` and at most 100,000 inodes. These are whole-filesystem limits. Directory metadata, staging for atomic replacements, journal and reserved space reduce usable payload. Budget headroom and test your largest restore. Sparse files are also checked against the logical byte limit after each job. Unsupported files and failed post-job checks isolate the volume.
4. Mount a dedicated, private NFSv4 export directly at the backup directory. Supply the exact server and export shown in the mount source. Use an independent failure domain, trustworthy storage transport, separately administered immutable retention and monitored free space. Before first start, provision a permanent `.sandbox-backup-id` file containing 32 random bytes encoded as 64 hexadecimal characters on the verified mount. Keep a copy of its identity with the private recovery records. Keep the independent recovery key in a different, restricted location. Never replace a missing marker or key to clear an alarm.
5. Verify a preloaded image by its approved immutable digest. Keep cgroup v2, seccomp, CPU, memory, swap and PID enforcement enabled. Reserve at least 1 GiB beyond concurrent job memory. Total configured job CPUs must fit the visible CPUs. Leave CPU headroom for the Docker engine, storage and host. Confirm each cap with a bounded exhaustion drill on a disposable VM before admitting work.

Use the same service flags for checks, startup and offline checkpointing. In this example the operator supplies the five absolute paths or identifiers in the environment, with the key variable holding a **filename only**.

```sh
protected=(-production -data "$data" -image "$image_digest"
    -backup-dir "$backup_mount" -backup-source "$nfs_source" -key-file "$key_file"
    -volumes 2 -concurrent 1 -volume-bytes 1073741824
    -timeout 300 -backup-interval 5m -retain 4)
sandboxd -check "${protected[@]}"
```

The check reads filesystem totals, mount roots, device separation, directory access, free bytes and inodes, the marker, key, available memory, image and runner prerequisites. A client can report a writable mount while the NFS server denies writes. Preflight queries access without creating files. Confirm publication and readback of an actual snapshot before admitting work. A stored production layout requires the same backup source, marker and recovery key. The source name and NFS type alone cannot establish physical independence, durable media or separate deletion privileges. Validate those on the storage side. Mount names requiring escaping in Linux mountinfo are unsupported.

After preflight, run `sandboxd "${protected[@]}"`. The production layout uses schema 2 with durable slot assignments for persistent and temporary jobs. A server without `-production` refuses this schema. To migrate from schema 1 use a drained checkpoint and a fresh restore into provisioned slots. Never switch the layout of existing data in place.

### Admission, monitoring and response

State and spool must retain 256 MiB and 4,096 free inodes beyond outstanding reservations. Bulk transfers are capped at the job concurrency limit and reserve their maximum size until the client finishes. Production admits one snapshot writer at a time and checks backup headroom for a maximum archive plus reserve. The scheduler polls at most every 30 seconds when idle. Production jobs have an absolute 600-second maximum, with a shorter effective limit as unsaved changes age. Starting a job must leave the dirty window at most ten minutes. At ten minutes, stop granting new writes and let admitted jobs settle. This leaves a five-minute margin for a candidate fifteen-minute recovery objective. Delays, storage faults and long cleanup can exceed it.

After a successful encrypted readback the service records a snapshot digest, verification time and volume and state generations. It also rechecks one older snapshot per sweep when verification is at least five minutes old. A failed readback marks that object invalid and requests a replacement. Production retains the configured newest automatic copies, high-frequency points for fifteen minutes and one available point per UTC hour over 24 hours and per UTC day over seven days. Rotation runs after a successful new automatic backup. Manual, invalid and whole-service copies require independent operator review. Never use ordinary rotation as an immutable retention policy.

- `GET /healthz` checks local state availability. Use `sandbox info` for runner readiness. The administrator's `GET /v1/usage` includes a supplemental `operator` object with process timings in microseconds, transfer reservations, rejected requests, recovery volumes, expired write windows, invalid snapshots and the latest readback. Production adds slot counts and sampled backup and capacity information. API timings cover authenticated handler work through response preparation, including refusals. They exclude response streaming and anonymous endpoints. There is no remote collector.
- Run `sandboxd -diagnostics -data "$data"` to preview a local JSON summary, including cold indexes, reports and logical byte counts. It reads the current state and file metadata without opening a listener, starting jobs or reading job bodies. Counts can change during archival. Review before saving to a new private file with `umask 077` and shell noclobber enabled. Keep raw state, reports, tokens, keys, URLs and access logs out of diagnostic attachments.
- For `429`, honor `Retry-After` and reconcile the operation by key. Avoid automatic write replay. For `storage_pressure` check state, spool, workspace and backup bytes and inodes. For `memory_pressure` drain work. For `quota_unavailable` compare the mounted device and its total limits, then stop the service, repair the original slot and restart. Never recycle a slot containing unexplained data. An unconfirmed job still consumes its concurrency slot.
- For `backup_fence` or `backup_offline` check the mount, source, marker, recovery key, latest verified point and active jobs. The cached mount result expires after 90 seconds. A write to the backup store rechecks the mounted target using its open directory descriptor. Hard NFS outages can stall filesystem calls. Restore storage connectivity, confirm a successful new readback and rehearse recovery before raising load. Preserve suspect objects for investigation. Check duplicate alerts by condition and acknowledge them only after recovery.
- For `state_unavailable` or cleanup uncertainty stop admission, retain the state directory, compare Docker labels and storage ownership and check the original operation. Restart only after disk health is restored. Confirm cleanup before reopening the volume. Recovery never reruns old commands. If authority or contents remain uncertain, keep the original isolated and restore a separate copy.

### Request a checkpoint without restarting the service

Use this option on a dedicated host where job submissions can pause and file saves may be delayed. Start the server with `-checkpoint-on-signal` and an existing external `-backup-dir`. In production keep the same protected configuration and independent key. Only an operator with local process control can trigger the copy. Leave the option off if the service supervisor uses SIGUSR1 for another purpose. No network endpoint accepts the signal, destination or recovery key.

For a systemd user unit, add the option to the service command and confirm that the running main process has it enabled. Send one signal to the main process of the configured unit. For a foreground supervisor use its verified child PID. Never use a process-name wildcard.

```sh
systemctl --user kill --kill-whom=main --signal=USR1 ramulus-sandbox.service
journalctl --user -u ramulus-sandbox.service --since '5 minutes ago' -f
```

1. The daemon logs `Checkpoint requested` with a new generation name. It retains the exclusive state lock and stops admitting new writers. Active jobs can finish or be canceled. A copy waits for cleanup, storage operations and any running maintenance sweep. The daemon refuses unresolved state.
2. After drain, the daemon captures the state revision and recovery time. It copies the workspaces, snapshots, receipts, results and encrypted catalog under a fresh `checkpoint-<32 hex digits>/` on the configured target. Reads, receipt lookups, matching replays and administrator revocations remain available. A workspace can accept file uploads and conditional saves once its original files are isolated. Other new mutations receive HTTP 429 `checkpoint_busy` without a receipt. Respect `Retry-After` before retrying a refused action. Reconcile any lost response with its original key first.
3. Inspect `sandbox usage` or the usage section in Settings. The current process reports `draining` or `copying`. A successful readback advances the last verified service point. Failure preserves the previous point. This in-memory status resets on restart. A volume snapshot alone cannot advance it.
4. Require `Checkpoint complete` and save the entire JSON report, including the generation name, point and catalog digest, in a separate trusted inventory. The recovery point predates all file saves, their receipts and any revocations made during copying. A restore disables all previous credentials. Reconcile post-point operations and revocations separately before enabling access.
5. Wait for a final log entry before scheduling another copy. Signals can coalesce. Overlapping requests are ignored. Failure, a missing report or interrupted shutdown leaves the generation unconfirmed. Preserve it for inspection and keep the previous verified generation. The daemon releases the pause when the attempt returns. A 15-minute cancellation deadline covers drain and copy. A blocked filesystem call can extend the pause, so monitor storage health and elapsed time independently.

**File saves during copying.** The daemon retains the original directory inventory and open files for complete workspaces within a shared budget of 128 entries, reduced to one eighth of the process descriptor limit on small hosts. Files and directories both count. Uploads replace files atomically. An overwritten file can still occupy disk space until its archive closes. Size the workspace for retained bytes and the staged replacement. Workspaces outside this budget stay fenced through publication and readback of their own archive. Large trees, a slow drain and storage outages can still delay saves. Jobs, volume lifecycle changes, snapshots and rotation wait for the full copy.

At most 64 new file operations can acquire receipts during one generation, including failed conditional saves. A hot history with 576 receipts blocks further file admissions. The service defers archival to preserve both cold indexes. Credential revocation and matching replays stay available separately. The recovery point excludes every later save even if that save finished before the backup did. If a maintenance operation needs a complete write freeze, fence the clients and use the offline workflow.

In protected mode, the daemon checks the destination before reopening files. It resamples after the workspace batch and after historical copies when the last observation is at least 30 seconds old. A stalled copy can outlast the 90-second observation limit. Early saves then stop. The key, dirty window, slot, transfer reservations, free space and inode limits still apply. A completed checkpoint refreshes the admission check with the final verified mount and its free bytes and inodes. A valid generation can leave insufficient room for another snapshot. Check `admissionPaused` before resuming submissions. A failed copy discards cached approval even if the filesystem returned only a generic error. The last verified recovery point stays intact. A fresh maintenance probe or a successful checkpoint must confirm storage health before new writes can resume. A canceled drain before copying leaves the previous sample subject to its normal expiry.

Each request makes a full copy. Budget space for every retained snapshot, current volume, catalog and local staging. Reserve time for drain, possible file pauses and the next backup sweep. External retention and independent deletion privileges are still required. Measure actual point age before offering a recovery target. Use `scripts/rehearse-live-checkpoint.sh DIRECTORY_WITH_BINARIES` on a test host to exercise two generations and recover the first. It uses a private loopback installation and synthetic data.

### Whole-service checkpoints and independent recovery

Run `./scripts/rehearse-state.sh DIRECTORY_WITH_BINARIES` for a private loopback rehearsal. This uses synthetic files and tests exclusive locking, service and single-volume restoration, receipt lookup and invalidation of old credentials. It performs no real Docker job or host-loss drill.

For an offline checkpoint, stop new submissions, finish writers, verify cleanup, stop the server and fence other writers. Supply the original service settings. Production requires a **new direct child** of the verified backup mount. A default installation can use a separate private target outside its state tree.

```sh
sandboxd "${protected[@]}" -checkpoint "$backup_mount/$generation"
```

The command obtains the writer lock and refuses unresolved jobs, incomplete history indexes and known invalid copies. Each generation contains authenticated current workspaces, retained snapshots and an encrypted catalog with state, settings, binary digest, key reference, mount identity, credentials, receipts and results. Store the returned `catalogSha256` and point independently with the release and configuration records. Protect the service unit, TLS configuration, image, exact binaries and escrowed key separately.

Record `catalogVersion` from the checkpoint and restore reports. The offline diagnostics field `nextCatalogVersion` estimates the next format from the live counts. Recheck after draining. The `stagedHistory` count covers interrupted temporary writes left in the history directories. Inspect these files with the service stopped. They remain on disk and are excluded from backups. Unknown entries, missing job admission receipts and conflicting hot and cold records block the checkpoint. Both versions use the same encrypted archive. User volumes retain the 100,000-entry limit.

- Version 1 stores up to 99,996 history files. Count each cold receipt, each key index and each job result. The remaining four entries are the two index directories, state and manifest. Older binaries can read this layout.
- Version 2 is selected automatically for larger histories. It verifies each receipt against its key index and stores the original bytes once, followed by job results. Full recovery rebuilds both indexes before publishing state. A single-volume restore imports no history. Older readers reject version 2. Keep a compatible reader, the matching configuration and a verified prior generation for rollback. Never trim receipts or edit a manifest to change versions.
- Production checks free bytes and inodes on the `spool` filesystem before creating a generation and again before staging. Budget for the catalog files and directories, one extra block per file and the production reserve. Active transfers and the catalog share this budget. A slow download can block a backup. New transfers may be refused while the catalog is being prepared. Version 1 includes both receipt indexes. Version 2 uses one stream with four extra bytes per receipt and job result. If capacity is unknown or insufficient, preserve history and restore headroom. Use a fresh generation name if an incomplete directory remains.
- Allow separate space for the encrypted generation on the backup filesystem and, on recovery, both the extracted catalog and rebuilt history. The catalog has a logical limit of 1 TiB. The state, manifest and each history record are individually limited to 256 MiB. A protected full restore checks both file counts and estimated allocation, including one extra filesystem block per file, after extracting the catalog. Actual safe capacity depends on storage and the recovery time budget.

Both checkpoint modes require drained writers. At most two workspace archives are built concurrently. Each is verified before and after publication. The catalog waits for all workspace and historical objects. Allow for two active streams when sizing the target. Automatic volume snapshots do **not** advance the whole-service point. Set the actual protection level by the oldest required consistent point. If draining and verifying generations cannot meet the target under load, narrow the protected scope. Keep checkpoints under external retention with independent deletion controls. Never treat an incomplete directory as a generation.

On an isolated substitute, fence the old host and storage first. Verify source, binary, image and catalog identities and retrieve the key separately. Use a new data directory for each operation. These commands recover into ordinary local storage for inspection.

```sh
sandboxd -data "$fresh" -key-file "$retrieved_key_file" \
    -restore-state "$generation_copy" -expect-sha256 "$catalog_digest"
sandboxd -data "$single" -key-file "$retrieved_key_file" \
    -restore-state "$generation_copy" -expect-sha256 "$catalog_digest" \
    -restore-volume "${original_volume_id:?set the original volume ID}"
```

Omit `-restore-volume` only for full-service recovery. An explicitly empty selector or generation is rejected before the destination is created.

For protected cutover use the replacement host's production flags, pre-provisioned empty slots and a **fresh backup mount** with its own marker. Run the checks before starting. A full restore retains original workspace IDs, receipts, results and revocation records, disables every old device and creates a new administrator token. A single-volume restore creates a new volume ID without importing credentials, history or snapshots. Continue passing the retrieved `-key-file` on every start. A failed restore can leave private staging data. The daemon refuses to open a directory marked as recovering, even if a state file is present. If the final marker cannot be confirmed, publication is uncertain. Isolate the destination, keep its evidence and retry in a fresh directory. Never clear the marker manually.

Before cutover, compare file hashes and application reads, recover by both recent and archived operation keys, confirm all old credentials fail, explicitly reauthorize devices, check a new task and verify the write fence. Reconcile side effects since the selected point and never replay an uncertain command. Measure RPO from the last consistent point to fault injection and RTO through these final checks. The command's `elapsedMs` covers only its own work. To roll back, fence the candidate, preserve its new writes and restore the generation matched to the older release. Reconcile later revocations and receipts first. Repeat authorization, old-client and workload checks before switching traffic.

### History profile and signed operational evidence

Run the opt-in storage test on an isolated reference machine with a private temporary directory. It creates synthetic receipts using the durable archive path, reopens the server and reads 100 recent and 100 archived keys. Keep a separate baseline on the same machine. Review a storage migration if restart exceeds five seconds or either p95 exceeds 200 ms. The profile measures handler latency and logical bytes. Measure process startup, disk allocation, peak usage and live request latency separately on the target host.

```sh
SANDBOX_HISTORY_PROFILE=1 go test -count=1 -timeout=10m -v -run '^TestHistoryProfile$' ./internal/server
sandboxd -verify-evidence "$review_dir" -trust-key "$trusted_public_key"
```

The second command checks one platform's review packet offline. Use an independently trusted verifier and a separately distributed PEM PKIX Ed25519 public key. Supply a detached 64-byte `review.sig` over the exact `review.json` bytes. An authorized external reviewer signs the packet after independent review. The verifier never signs, executes packet contents or promotes builds.

- `review.json` contains `revision` (40 or 64 lowercase hex digits), `platform` (`linux/amd64` or `linux/arm64`), `imageSha256`, `toolchain`, `files` and [`grants`](#core-grant-inventory). The files map binds the exact SHA-256 of `sandbox`, `sandboxd`, `bundle.tar.gz`, `source.tar.gz`, `offline.tar.gz`, `sbom.json`, `operations.json`, `samples.jsonl`, `rollback.log` and `rebuild.log`. Digests use 64 lowercase hex digits. Capture the running build's anonymous source and compare a disconnected rebuild. The CycloneDX inventory must identify the bundle SHA-256 in `metadata.component.hashes` and include versioned components with licenses.
- The exact operations fields and required checks are defined in [operations.go](../internal/evidence/operations.go). Supply actual measurements, including `hotUs` and `coldUs` arrays, restart milliseconds, logical history size and capacity. Use eight or more volumes of at least 512 MiB, 10,000 receipts and one verifiable write each minute. Record three distinct losses for each of `volume` and `service`, including a busy writer. Use distinct, non-overlapping fault-to-ready windows within each scope. A single outage can test both scopes. Every use of the same catalog digest must identify the same recovery point. Each drill records UTC timestamps for `point`, `fault` and `ready`, the catalog digest, scope, busy status and completed verification. The verifier applies worst-case limits of fifteen minutes RPO and sixty minutes RTO.
- Include an ordered `writes` array in each drill. Use distinct synthetic marker files on the selected volume. For every confirmed write include UTC `issued`, `confirmed`, `readback`, the lowercase SHA-256 of the bytes read back as `sha256`, and `restoredSha256` from that recovery. Start with a confirmed marker at or before the point. Confirmations must be strictly increasing with gaps of at most 60 seconds through the fault, including the final interval. A pre-point marker must match. Record an empty string only for a confirmed absent post-point marker. Retain failed attempts and raw evidence separately. Resolve ambiguous operations before accepting any drill. Older packets without these observations require new evidence and a new signature. Preserve originals.
- Use at least 24 consecutive one-hour samples. Run at 70% of measured safe concurrency, rounded up, with at least five minutes at capacity and a verified excess rejection every hour. Include short commands, file I/O, longer jobs, expected failures, timeouts and cancellation. Record non-fault valid requests, platform failures, unresolved outcomes and cleanup backlog. Each distinct phase needs a valid request. Report the completed drain duration only after it has elapsed. Platform failures must stay below 0.1%, with no unexplained residual work after a ten-minute drain. Separate injected faults and expected failures in the raw samples. Keep exact commands, versions, environment, reviewer, failure windows, risks and unrun checks in the evidence.
- The checker validates the signature, digests, required declarations, counters and thresholds. Reviewers must reconcile the signed summaries against raw evidence, confirm the environment and inspect recovery and rollback themselves. A passing packet provides no automatic release authorization or guarantee for a different capacity or trust domain.

#### Core grant inventory

Build the `grants` array from the reviewed revision and the exact `source.tar.gz` bound by the signed file digest. The checker reads that archive without extracting it. Use the regular files emitted by `sandboxd -source` in one gzip stream under `sandbox/`. The [release archive limits](provenance.md#verify-a-standalone-release-before-unpacking) apply. Links, duplicate or case-colliding names, file and directory conflicts, and ambiguous paths fail verification.

- Each row contains `scope`, `recordSha256` (the lowercase SHA-256 of the private grant record), `agpl3Only` and `commercial`. Both declarations must be true. Keep agreements and private details outside the packet and published source. Preserve required attribution.
- Give a case-sensitive file path such as `source.go` or a recursive directory ending in a slash such as `internal/server/`. Omit the archive's `sandbox/` prefix. Use forward slashes and literal names. Labels such as `core`, globs and dot segments cannot stand in for paths. Use multiple rows for disjoint scopes or contributors sharing a file. Every row must match at least one core file and every core file needs coverage.
- Follow the [license map](../LICENSE). The Apache-2.0 trees `api/`, `sdk/`, `cmd/sandbox/`, `examples/` and `conformance/` are outside this check. Review `LICENSE`, `LICENSES/`, `THIRD_PARTY_NOTICES.md` and generated `internal/web/ui/` outputs separately through [provenance and dependency checks](provenance.md#rights-upgrade-and-recovery-review). Cover the remaining files, including root build inputs, documentation, tests, `apps/web/public/` artwork and the classic console in `internal/web/static/`.

Compare the archive with the reviewed source manifest and reconcile every contributor against the private records under the [contribution rules](../CONTRIBUTING.md). Coverage alone cannot establish authorship, legal authority or completeness of the archive. If an older packet has vague or unmatched scopes, preserve it and submit a corrected inventory for independent review and a new authorized signature.
