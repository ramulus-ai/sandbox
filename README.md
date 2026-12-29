[简体中文](README.zh-CN.md)

# Ramulus Sandbox

Run a build in a disposable workspace or keep your files and come back from another device. The server, browser console, CLI and Go SDK work without an account, a license server, a cluster or a hosted API. Jobs use a local, preloaded Linux container image.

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
- No egress policy backend, published preview ports, memory snapshots, cross-region failover or live multi-tenant scheduler are included. There is no default telemetry. Do not include credentials in job commands or output.

## Build, operate and extend

[HTTP v1](api/README.md) · [SDK and CLI](sdk/README.md) · [Installation and recovery](deploy/README.md) · [Build example](examples/ci/main.go) · [IDE example](examples/ide/main.go) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

Run `./scripts/verify.sh` for offline tests and a migration rehearsal. On a dedicated Docker machine run `./scripts/verify.sh --linux` for live container, reconnect and process-loss checks. Run `node --test internal/web/client.test.mjs` with Node 24 for the console tests. The default build uses the Go standard library and embeds the console and matching source archive. `GET /source.tar.gz` serves that archive without authentication. Keep runtime data outside this tree.

The [licensing map](LICENSE) covers AGPL-3.0-only or separately negotiated commercial terms for the core and Apache-2.0 for independent clients, the protocol, examples and conformance tests. See [third-party materials](THIRD_PARTY_NOTICES.md).
