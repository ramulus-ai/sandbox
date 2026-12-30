[简体中文](README.zh-CN.md)

# Ramulus Sandbox

Run a build in a disposable workspace or keep your files and come back from another device. The server, Workbench, CLI and Go and TypeScript SDKs work without an account, a license server, a cluster or a hosted API. Jobs use a local, preloaded Linux container image.

## First build

Use a dedicated Ubuntu machine or VM for **one trust domain**. Start as a non-root user with access to the local Docker Engine socket. Install Bash and Docker with cgroup v2, memory, CPU, PID and seccomp support. The daemon must use the same filesystem and numeric user IDs as the server. Rootless Docker, remote contexts and user namespace remapping are currently unsupported.

With Git and Go 1.25 or later installed, clone this repository and run the first build.

```sh
git clone https://github.com/ramulus-ai/sandbox.git
cd sandbox
./scripts/quickstart.sh --pull
```

The installer downloads `alpine:3.22` only if it is missing. Preload the image and omit `--pull` for offline use. With a verified [Linux bundle](deploy/README.md#install-a-binary-bundle), run `./scripts/quickstart.sh --prebuilt --pull` from its extracted `sandbox/` directory without Git or Go.

The script installs the server and CLI, runs a small HTML build on a private loopback port, writes `build-report.txt`, confirms cleanup and stops its server. It leaves the installation and data intact. On subsequent runs start the server directly.

```sh
export PATH="$HOME/.local/lib/ramulus-sandbox:$PATH"
sandboxd
```

Open the [local console](http://127.0.0.1:7460) in a browser on the same machine, or run the CLI in another terminal.

```sh
export PATH="$HOME/.local/lib/ramulus-sandbox:$PATH"
export SANDBOX_TOKEN_FILE="$HOME/.local/share/ramulus-sandbox/admin.token"
sandbox info
sandbox run -- sh -c 'printf "hello from %s\n" "$PWD"'
sandbox volume create notes
```

To connect another device, enable TLS on a trusted address using `-listen`, `-tls-cert` and `-tls-key`. Request a code in the console or with `sandbox login --pair`. Check the code against that device. Approve it locally using `sandbox pair CODE laptop --ttl 1h --volume VOLUME_ID`. Omitting `--volume` grants access to the entire shared workspace domain. Only the new device receives its token. Never send another device the administrator file.

## What survives

- Jobs have a deadline. Closing a tab leaves a job running. `sandbox job wait JOB_ID` retrieves the result. A running job can host a reconnectable, line-oriented `sh` session. Shell memory ends with the job.
- A persistent volume has one writer. Stop leaves files intact. Starting another job reopens the same volume. Permanent removal requires an administrator, a stopped volume and an exact ID confirmation. Snapshots have a separate lifetime.
- Snapshots are encrypted and read back before publication. By default they are local and manual. Set `-backup-dir` to a separate mounted destination when enabling automatic protection. Store `recovery.key` separately and test a fresh restore. Device grants stay with the original server.
- The runner disables external networking, uses a read-only root, and limits CPUs, memory, processes and output. The workspace bind mount has a logical quota checked at file and job boundaries. Provision an independent filesystem quota for a hard write limit. Keep the Docker socket, data directory, backups and other processes out of task mounts. A container shares its kernel with the host. Use separate VMs for mutually untrusted tenants.

## From a first run to a working project

In **Workspaces**, choose a temporary task or keep files. Run the example, inspect the report and cleanup status, then open the generated file. Use the same workspace from a paired device. Files, runs, a terminal and backups share a view. The details pane shows whether changes still need a verified copy. On a phone use the bottom navigation and the details sheet.

The [Workbench](packages/workbench-ui/README.md) is a self-contained React and TypeScript application with English and Simplified Chinese, system appearance and keyboard navigation. It ships in the Go binary. The [classic console](http://127.0.0.1:7460/classic) remains available on the standalone server. Save drafts and resolve pending writes before switching versions. The older view does not provide conditional editing.

- [File revisions](api/file-revisions.md) protect text edits. If a file changes elsewhere, compare the versions and save a copy. An older server keeps the editor read-only. Review replacement warnings on uploads.
- [Managed templates](api/templates.md) use preloaded images and disposable dependency mounts. An optional [verified input](api/templates.md#verified-input) lets the service fetch one approved file per run. The [offline restore rehearsal](deploy/template-rehearsal.md) checks that a project rebuilds from a lockfile without preserving an installed dependency tree.
- [Interactive sessions](api/interactive.md) offer an optional PTY and a separate local preview origin. Preview is an authorized, bounded static response. Guest networking and public port forwarding stay disabled.
- [TypeScript SDK](sdk/typescript/README.md) and [Go SDK](sdk/README.md) support independent IDEs, agents and automation. Start with the [standalone examples](examples/typescript/README.md) and [compatibility tests](conformance/README.md). No Ramulus installation is required.

## Choose a deployment

| Scope | Components and limits |
| --- | --- |
| Personal or trusted team | Start with one Go daemon and local Docker. No Node process, database, billing account or license server is required. No telemetry is enabled by default. |
| Protected single host | Provision hard per-slot filesystems and an independent backup target before selecting [production mode](deploy/README.md#opt-in-protected-storage-on-one-trusted-linux-machine). Rehearse a full state recovery separately from restoring one volume. See the [measured capacity](deploy/capacity.md) and [load exercise](deploy/soak.md). |
| Dedicated enterprise pilot | The optional [Node and Hono service](apps/control-plane/README.md) uses PostgreSQL, OIDC, scoped roles, service accounts, audit, queues, events and limits. Use [dedicated nodes](deploy/node.md), [single-project storage](deploy/node-storage.md) and [verified transfer copies](deploy/team-transfers.md). A restored copy never takes over the source automatically. |
| Shared hosting | Keep admission closed. The [hardware adapter](deploy/hardware.md) requires approved infrastructure and an independent verifier. Use the [review checklist](deploy/hosting-review.md) before any decision. Cross-domain availability and settlement have no production sign-off here. |

Plan [operator approvals](deploy/team-operator.md), [database recovery](deploy/team-recovery.md) and [cost comparison](deploy/costs.md) for a dedicated installation. Replace example prices and workloads with your own records before making a purchase or margin decision. No memory snapshots or transparent cross-region failover are promised. Keep credentials out of job commands and output.

For a two-window usage export, the offline operator offers `ledger` for v1 JSON and [`ledger-stream`](deploy/team-operator.md#stream-a-v2-capture) for a private v2 NDJSON file with up to 2,000,000 deliveries.

## Build, operate and extend

[HTTP v1](api/README.md) · [Install, upgrade and recover](deploy/README.md) · [Build example](examples/ci/main.go) · [IDE example](examples/ide/main.go) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

Run `./scripts/verify.sh` for offline tests and a migration rehearsal. On a dedicated Docker machine use `./scripts/verify.sh --linux` for container, reconnect and process-loss checks. Developers can [build the browser](apps/web/README.md), [rebuild offline](deploy/offline-web.md) and [verify provenance](deploy/provenance.md). The default Go build embeds the generated assets and their matching source. Download that source at `GET /source.tar.gz` without authentication. Keep runtime data outside the source tree.

The [licensing map](LICENSE) covers AGPL-3.0-only or separately negotiated commercial terms for the core and Apache-2.0 for independent clients, the protocol, examples and conformance tests. See [third-party materials](THIRD_PARTY_NOTICES.md).
