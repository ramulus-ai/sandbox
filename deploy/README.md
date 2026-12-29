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

**Run `make rehearse` first.** It starts an isolated daemon, saves a binary draft, takes an encrypted snapshot and export, issues and revokes a scoped device credential, and checks for HTTP 401 after restart. It then opens fresh state with a separate copy of the recovery key, imports the export and restores the snapshot into distinct new volumes. Both downloads must match the draft byte for byte. The script removes its private test directories on exit. Repeat on a second machine with real backup media to test disaster recovery.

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

1. Run `make verify` on the candidate source and rehearse on isolated data. Record the active binaries, image digest, unit, flags, source and backup generation. Stop new requests, drain jobs, verify cleanup and stop the service. Confirm no other writer remains.
2. Preserve a verified offline copy of the **whole** data directory, external snapshots, unit and any external key at this cutover. Preserve ownership and permissions. Encrypt state at rest and keep access to keys separate. Do not copy a live state file on its own.
3. Move the existing installation directory to a new private sibling on the same filesystem. Run `./scripts/install.sh` from the candidate tree. It leaves existing data alone. Start the service under restricted access. Check health, runner, backup status, files, revocations and a disposable demo before allowing writes.
4. On failure stop the candidate. Preserve its binaries and any changed state separately. Put the previous installation, unit and image back. If the candidate opened state, restore the matching pre-upgrade generation into empty paths before starting the old binary. Reconcile any newer writes and revocations first. Never merge directory trees or run both writers. Reload systemd, restart and repeat the checks before switching access back.
