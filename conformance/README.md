<!-- SPDX-License-Identifier: Apache-2.0 -->

# Docker and SDK conformance

## Verify live whole-service recovery

Run `./scripts/verify.sh --linux` on a dedicated Linux Docker host. To exercise an exact prebuilt daemon, use the Go tests directly.

```sh
SANDBOXD_TEST_BIN="$PWD/bin/sandboxd" go test -count=1 -v -run '^TestDocker' ./conformance
```

The live checkpoint case starts a disposable service on loopback and waits for a container to modify a workspace. It requests a generation while the job still owns its files, verifies admission control, finishes the job, updates the workspace again and abruptly stops the service. Recovery into a fresh directory must reproduce the job's final file, output and original receipt while excluding the later edit. Set `SANDBOX_CHECKPOINT_COPY_TEST=1` alongside `SANDBOXD_TEST_BIN` to add 32 MiB of synthetic files. This mode requires a successful save with the previously refused key, a readback while the copy is underway and an identical operation after replay. Missing the copy window fails the check. Reserve space for the original, archive, restored data and transfer buffers. The key and completion record stay outside the original state. This checks one local failure boundary. Independent host loss, backup transport and recovery time objectives require separate drills.

`TestDockerTerminalSlowCreate` sends a shell line immediately after job admission and repeats the request with its original key. A private wrapper delays `docker container create` by seven seconds for this daemon alone and forwards every call to the real Docker CLI. The test checks the shell response, exactly one append in the disposable workspace, a zero exit status and cleanup. Both tests keep the 20-second first-write limit and report only timing, counts and status if that wait fails.

`TestDockerTerminalCancelDuringStartup` holds the start command after real container creation. It confirms that cancellation rejects new input, no guest shell is invoked and cleanup finishes.

## TypeScript SDK conformance

Run the same built client against a baseline daemon from `cf1ba3f` and a current daemon. Use Node 24 and the repository's installed workspace dependencies. From the repository root, build the SDK and its public contracts once.

```sh
pnpm --filter @sandbox/sdk... run build
```

## Run a local binary

Use a dedicated test machine. Each invocation starts its own daemon on an ephemeral IPv4 loopback port, reads its generated administrator token from a private temporary directory and removes that directory after stopping the daemon. The daemon inherits the configured local Docker environment. These commands cover a host without a ready runner.

```sh
SANDBOXD_TEST_BIN=/path/to/baseline/sandboxd node conformance/typescript.mjs baseline offline
SANDBOXD_TEST_BIN=/path/to/current/sandboxd node conformance/typescript.mjs current offline
```

On a dedicated Linux runner with local Docker access, the required resource controls and a preloaded `alpine:3.22` image, repeat both commands with `online`. Each profile checks its expectations against `info()` before writing. `baseline` requires legacy file access without revision support. `current` requires `file-revisions`. The second argument must match actual runner readiness. A mismatch fails the run.

## Run against a disposable loopback service

For a separate VM, start the daemon with fresh private data on guest loopback and forward the port to local loopback. Provide the test administrator token via a private file. Leave `SANDBOXD_TEST_BIN` unset.

```sh
SANDBOX_URL=http://127.0.0.1:17460 SANDBOX_TOKEN_FILE=/path/to/test/admin.token \
  node conformance/typescript.mjs current online
```

Use a fresh service per invocation. The script checks for empty resource and receipt lists, then creates volumes, credentials and operations. The caller owns shutdown and disposal of external daemons, credentials and test data, including after failures. Never point these probes at a shared service.

## What a pass covers

Both profiles exercise pairing, scoped access, revocation, cache clearing, legacy upload and download, and recovery using original idempotency keys. The harness injects transport failure before sending a POST and after consuming a real admission response. It verifies that replay cannot issue a secret twice. The current profile also checks conditional creation and replacement, replay, stale writes, and interoperability with legacy file reads.

Offline runs require an explicit runner-unavailable response and no admitted jobs. Online runs exercise real task execution and recovery, file writes, argument boundaries, nonzero exits, missing executables, timeouts, output limits, terminal input replay, cursor resumption across clients, cancellation and cleanup. The terminal probe uses the v1 pipe shell. It does not enable PTY or preview listeners.

The script prints each passed stage and exits nonzero on failure. Save the profile, mode and binary revision with the output. The profiles check capabilities and behavior. Supply the intended binary from each revision independently.
