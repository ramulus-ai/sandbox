<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sandbox Go SDK and CLI

Run jobs, reconnect by ID and recover files on a self-hosted Sandbox v1 server. These clients use Go 1.25 or later, the standard library and HTTP. They need no account, external services or server implementation packages.

## Get a build report

Follow the [first build](../README.md#first-build) and start `sandboxd` on loopback. Run the following commands from the repository root in a second terminal. They use the default installation's administrator token on this machine and a runner image with `sh`, `cat`, `grep` and `wc`. Adjust the token path for a custom data directory. Keep tokens, reports and backups out of source control.

```sh
go build -o ./bin/sandbox ./cmd/sandbox
unset SANDBOX_TOKEN
export SANDBOX_URL=http://127.0.0.1:7460
export SANDBOX_TOKEN_FILE="$HOME/.local/share/ramulus-sandbox/admin.token"
./bin/sandbox demo --out sdk-report.txt
cat sdk-report.txt
```

The disposable job builds an HTML page and checks its title. The CLI retrieves stdout from the completed job and saves it to a new file. Check for `exit 0` and `cleanup confirmed` in the summary. The report should look like this.

```text
Ramulus Sandbox build report
Built index.html (25 bytes)
Title check passed
```

The CLI refuses to overwrite a file. With no `--out` the demo uses `build-report.txt`. A failed job, empty or truncated report, or unconfirmed cleanup leaves the destination untouched. Use `./bin/sandbox health` for an anonymous probe and `./bin/sandbox info` to check runner readiness, image, isolation, network, limits, enabled features, backup configuration and access scope.

## Authenticate a device

The SDK requires HTTPS for pairing and authenticated requests outside loopback. The default server URL is `http://127.0.0.1:7460`. The CLI and SDK accept `SANDBOX_URL` and prefer `SANDBOX_TOKEN` over `SANDBOX_TOKEN_FILE`. An explicit CLI `--token-file` takes priority over both credential variables. Keep bearer tokens out of command arguments, URLs, job inputs and logs.

### Pair by device code

On the device, run the following command with `SANDBOX_URL` set to your server. With no token configured, plain `login` also starts pairing.

```sh
./bin/sandbox login --pair
```

Leave the device waiting. Verify its eight-character code directly with the administrator. In a separate administrator session on the same server, replace `CODE` and `NAME` and run the following command. Add `--volume VOLUME_ID` to limit access to one existing volume.

```sh
./bin/sandbox pair CODE NAME --ttl 1h
```

The administrator receives credential metadata. The waiting device keeps its verifier in memory, polls every two seconds and receives the one-time token. It verifies the token and saves the login locally. Start a new login if the code expires. With `--json` the device prints its public code and approval instruction as a JSON event on stderr.

### Issue a token file

An administrator can issue a device credential for **one existing volume**. Replace `VOLUME_ID` with the ID from `volume list`. Use a new path outside the checkout for the secret.

```sh
./bin/sandbox volume list
./bin/sandbox credential create editor --volume VOLUME_ID --ttl 1h --out "$HOME/editor.token"
./bin/sandbox credential list
```

Omit `--volume` to grant normal data access across the trust domain. Device credentials cannot delete volumes or snapshots or manage credentials. Lifetimes range from `1m` through `720h` in whole seconds, with `24h` as the CLI default. The token is issued once. The CLI writes it to a private file and omits it from all result formats.

Transfer only the device token over a secure channel. On the device, set `SANDBOX_URL` for the server and use either a token file on each call or a saved login.

```sh
unset SANDBOX_TOKEN SANDBOX_TOKEN_FILE
./bin/sandbox login --token-file "$HOME/editor.token"
./bin/sandbox info
./bin/sandbox logout
```

`login --token-stdin < "$HOME/editor.token"` also works. Login verifies the token with `GET /v1/info` before saving a plaintext, mode-`0600` file under `os.UserConfigDir()/sandbox/login.json`. The saved login is bound to its server URL and used only without an explicit credential. A failed login preserves the previous one. Logout forgets the local login. To disable the credential on the server, use `./bin/sandbox credential revoke CREDENTIAL_ID` as an administrator.

## Submit once and reconnect

```sh
./bin/sandbox run --cpus 1 --memory-mb 128 --timeout 30 --detach -- sh -c 'echo ready'
./bin/sandbox job list
./bin/sandbox job get JOB_ID
./bin/sandbox job wait JOB_ID --wait-timeout 2m --out result.txt
```

Replace IDs in these commands with values printed by the preceding calls. Arguments after `--` go to the runner as an argv array. Run waits by default. `--timeout` limits sandbox execution in seconds. `--wait-timeout` and Ctrl-C stop local waiting only. `job wait` resumes polling with GET requests. To request remote cancellation use `./bin/sandbox job cancel JOB_ID`.

Authenticated mutations have a key and a server operation ID. Anonymous pairing start and poll calls use neither. The CLI generates a key unless you supply `--key`. For automation, persist a unique key **before** submitting, especially with `--json`. Use 8–128 ASCII letters, digits or `_.:-` characters.

```sh
./bin/sandbox operation by-key REQUEST_KEY
./bin/sandbox operation get OPERATION_ID
./bin/sandbox operation list
```

If the response is lost, inspect the operation. For a job, pass its `resourceId` to `job wait`. To retrieve a mutation response, repeat the original command with the same `--key` and identical inputs. A changed payload conflicts with the key (HTTP 409). A fresh key starts a new operation. A credential replay cannot recover its secret. If the token was lost, revoke the original credential before issuing a replacement.

Use `--json` for scripts. Reads return the object or `{"items":[...]}`. Mutations return `{"key":"…","operationId":"…","value":…}`. File saves add `path`. Errors go to stderr with a recovery hint when available. Exit status is 0 for success, 2 for a usage error and 1 for other failures. A completed unsuccessful job returned by `run` or `job wait` still has its job result on stdout in JSON mode. `job get` reports the current state without waiting.

## Reconnect to a plain shell

If `info` advertises `terminal`, start a job long enough to attach. Adjust the timeout to the server limits. Use the job ID from the first command.

```sh
./bin/sandbox run --detach --timeout 150 -- sleep 120
./bin/sandbox shell JOB_ID
```

Each line is sent to a shell in the running job. Input is limited to 4,096 UTF-8 bytes including the newline. The CLI shows a plain text log, without TTY emulation. Ctrl-C disconnects locally. Reconnect with `./bin/sandbox shell JOB_ID --cursor CURSOR` using the printed byte cursor. Omitting the cursor reads the retained log. The server keeps only the last 64 KiB in memory while the job runs. A truncation notice means earlier bytes were lost. The shell command uses plain output only.

## Keep a workspace and recover it

```sh
./bin/sandbox volume create project
./bin/sandbox volume get VOLUME_ID
printf 'work in progress\n' | ./bin/sandbox file put VOLUME_ID draft.txt -
./bin/sandbox run --volume VOLUME_ID -- cat draft.txt
./bin/sandbox volume stop VOLUME_ID
./bin/sandbox file list VOLUME_ID
./bin/sandbox file get VOLUME_ID draft.txt --out draft-copy.txt
./bin/sandbox snapshot create VOLUME_ID
./bin/sandbox snapshot list
./bin/sandbox snapshot restore SNAPSHOT_ID recovered
./bin/sandbox volume export VOLUME_ID --out project.backup
./bin/sandbox volume import imported project.backup
```

A job wakes its volume automatically. `volume wake VOLUME_ID` also works. A busy volume requires job cancellation or completion before stopping. Stopped volumes retain their files. Uploads accept up to 16 MiB per file. Replace the final `-` in `file put` with a local file path to upload from disk.

Use `ListSnapshots` to check readback evidence. When supplied, `Generation` and `StateRevision` identify the captured state, `Digest` carries the server's SHA-256 value and `VerifiedAt` records the last successful check. A missing timestamp provides no verification. Honor `Invalid` even when an earlier check succeeded. A volume snapshot does not advance the whole-service recovery point.

Snapshot restore and encrypted backup import create new volumes. Import requires the same recovery key on the destination server. Inspect the restored files before switching. **Deletion is permanent.** Review `file list`, stop the volume and ensure you have a verified backup first. Only administrators can use `volume delete VOLUME_ID --confirm VOLUME_ID` or `snapshot delete SNAPSHOT_ID --confirm SNAPSHOT_ID`. Snapshots survive volume deletion.

Administrators can use `sandbox usage` to check a [live service checkpoint](../deploy/README.md#request-a-checkpoint-without-restarting-the-service). The Go client exposes optional process-local status through `Usage.Operator`. New jobs pause. File uploads can resume earlier on individual volumes. Any save accepted during copying is outside that recovery point. HTTP 429 `checkpoint_busy` carries no receipt. Check the original key after a lost response. Continue to use the original payload and key for a confirmed retry.

## Use the SDK

Import `github.com/ramulus-ai/sandbox/sdk`. `sdk.NewFromEnv()` reads only environment settings. `sdk.New(serverURL, token)` accepts explicit credentials. Clients are safe to reuse concurrently. Every request accepts a context. The following function takes a key already saved by the caller.

```go
package build

import (
    "context"

    "github.com/ramulus-ai/sandbox/sdk"
)

func Run(ctx context.Context, c *sdk.Client, key string) (sdk.Job, error) {
    started, err := c.StartJob(ctx, key, sdk.JobRequest{
        Command: []string{"echo", "ready"},
        CPUs: 1, MemoryMB: 128, TimeoutSeconds: 30,
    })
    if err != nil {
        return sdk.Job{}, err
    }
    return c.WaitJob(ctx, started.Value.ID)
}
```

- Generate keys with `sdk.NewKey()`. A mutation returns `sdk.Result[T]` with `Value`, `Key` and `OperationID`. Cancellation has its own operation ID. `Job.OperationID` identifies the original submission.
- `WaitJob` polls with bounded backoff. Inspect `State`, `ExitCode`, `Cleanup`, `Truncated` and the output. A job can fail even when the HTTP request succeeds. Use `GetJob` to inspect the effective image, network, CPU, memory and timeout.
- Use `errors.As` with `*sdk.APIError` for a rejection and `*sdk.UnknownOutcomeError` for an ambiguous write. Look up `GetOperationByKey` with a fresh context if the old one expired. After a lost response the SDK checks the key and may replay the identical JSON or file upload once. It never generates a replacement key.
- `DownloadFile` and `ExportVolume` stream to an `io.Writer`. Discard partial output if they fail. `ImportVolume` streams an `io.Reader`. Reopen the original backup for a deliberate same-key retry.
- Issue scoped access with `c.CreateCredential(ctx, key, sdk.CredentialRequest{Name: "editor", TTLSeconds: 3600, VolumeID: id})`. Store `result.Value.Token` privately. It is excluded from JSON. On `sdk.ErrTokenUnavailable` use `result.Value.ID` to identify the credential.
- For pairing, call `StartPairing` and display only `Code` and `ExpiresAt`. Pass the original challenge to `WaitPairing`. The administrator uses `ApprovePairing` with a key, the code and a `CredentialRequest`.
- For a shell, use `SendTerminal` with an empty input to open, then a fresh key for each new line, including its newline. `ReadTerminal` returns decoded bytes, the next cursor and the `Truncated` and `Closed` flags.

## Run the independent integrations

These programs read environment credentials directly. Use a credential with disposable job access for CI and permission to create and restore volumes for the IDE example.

```sh
go run ./examples/ci --out ci-report.txt
go run ./examples/ide
```

[CI](../examples/ci/main.go) sends a tiny build script as an argument, sets CPU, memory and time limits, and verifies success and cleanup before saving the report. Resume with `go run ./examples/ci --job JOB_ID --out recovered-report.txt`.

[IDE](../examples/ide/main.go) saves an uncommitted UTF-8 draft, stops the volume, snapshots it, then uses a fresh client to restore and compare the bytes. It keeps the original, snapshot and restored volume for inspection. Run `go run ./examples/ide --save-only` on one device, then `go run ./examples/ide --snapshot SNAPSHOT_ID` on another authorized device pointing at the same server.

The following checks use local HTTP fixtures. They cover the wire contract and failure handling without starting a runner.

```sh
go test ./sdk ./cmd/sandbox ./examples/...
go vet ./sdk ./cmd/sandbox ./examples/...
```
