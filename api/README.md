<!-- SPDX-License-Identifier: Apache-2.0 -->

# HTTP v1

The default origin is `http://127.0.0.1:7460`. Keep it on loopback or terminate TLS at the server. All paths below start with `/v1` except `GET /healthz` (state health), `GET /` (console) and `GET /source.tar.gz` (matching source). The response Link header points to the source. Inspect `GET /v1/info` for the API version, available features, image, actual runner readiness, access scope, backup configuration and limits.

When a device receives the `device-check` feature, it can send authenticated `HEAD /v1/info` to check access without probing Docker or backup storage. A 200 response confirms access at that instant. A 401 retires the local session. Neither response has a body. Runner readiness and capability changes still require GET.

Use `Authorization: Bearer TOKEN` for all v1 requests except pairing start and poll. JSON responses are objects or `{"items":[]}` lists. Times are RFC 3339 UTC. Treat identifiers as opaque. URL-encode query values. Mutations use JSON objects, including `{}` for no arguments, except binary transfers. Unknown JSON fields are rejected. Error responses use `{"error":{"code":"busy","message":"..."}}`. Check the status and code before displaying the message.

Negotiate optional [conditional file access](file-revisions.md) and [managed template jobs](templates.md) through `features` before using those routes. The separate `template-fetch` capability covers [operator-approved inputs](templates.md#verified-input).

## Recover a mutation

Generate an `Idempotency-Key` of 8–128 letters, digits or `_.:-` per intent. Keep the exact payload, URL, key and credential together. Admission returns `X-Operation-Id`. An identical retry returns the original admission response. Changed parameters yield 409. The same key belongs to a different namespace under another credential. Secret issuance is single-delivery. Pairing start and poll use their own protocol.

1. After a connection loss, query `GET /operations/by-key/{key}` with the same credential or `GET /operations/{id}`. `GET /operations` lists recent visible operations.
2. Use `resourceId` to read the current resource. Jobs return 202 immediately and settle independently. Operations are `running`, `succeeded`, `failed` or `interrupted`. A successful terminal input acknowledges enqueueing only.
3. For 409 `pending` wait and recheck. For 409 `unknown_outcome` inspect the resource before acting. A 404 while a request is in flight is inconclusive. Never create a fresh key automatically. Retry the original request with bounded backoff. If issuing a secret lost its response, revoke the credential identified by the receipt and request another.

## Tasks and interactive access

| Request | Inputs and result |
| --- | --- |
| `POST /jobs` | `{"command":["sh","-c","echo hello"],"timeoutSeconds":60,"cpus":1,"memoryMB":256}` with optional `volumeId`. Returns the job ID, operation ID, applied limits, image and network. |
| `GET /jobs` | Latest 100 job summaries. Fetch individual records for output. |
| `GET /jobs/{id}` | State, timestamps, stdout, stderr, exitCode, truncated, cleanup and optional error. Exit code -1 means unconfirmed. |
| `POST /jobs/{id}/cancel` | Request cancellation. Poll until cleanup is confirmed. |
| `POST /jobs/{id}/terminal` | `{"input":"echo hello\n"}`. Empty input opens the shell. Maximum 4096 UTF-8 bytes. |
| `GET /jobs/{id}/terminal?cursor=0` | Base64 `data` plus new byte `cursor`, `truncated` and `closed`. Use the returned cursor on reconnect. |

A command is an argument vector. Only an explicit guest shell interprets shell syntax. The operator selects a local image. No client-provided image, public port or network setting is accepted. CPU counts are integers, memory is MiB (minimum 32) and timeouts are positive whole seconds. Read ceilings from `/info`. Standard limits are 1 CPU, 512 MiB, 300 seconds, 128 processes and 64 KiB combined output per job. Defaults are 1 CPU, up to 256 MiB and up to 60 seconds. Two simultaneous jobs are allowed by default.

Omitting `volumeId` allocates a disposable workspace. Retrieve its report through the job record. Use a persistent volume to collect arbitrary files. A running job can become `succeeded`, `failed`, `canceled`, `timed_out`, `interrupted` or `recovery`. A job in recovery holds its slot and fences the volume until cleanup can be verified. Job retries never rerun a process after a server restart. Treat `cleanup: false` as unresolved.

With the terminal feature, the server opens one pipe-based `sh` inside a running job. The job owner, administrator or a credential scoped to its volume can attach. Standard output and error are combined into a rolling buffer with the job output limit. The shell and buffer end with that job. No interactive TTY, terminal screen emulation or persistent command history is assumed.

A line can be queued as soon as the job is admitted. The shell waits for the verified job container within the job deadline. Preparation and startup count toward that deadline. An accepted input can still be lost if the job exits, startup fails or the shell disconnects. Read the output and check the job before deciding what to do next. To resolve a lost response, use the original key and identical input. A new key can run the line twice. New input after cancellation or timeout returns 409 even while cleanup is pending.

See [guest terminals and local preview](interactive.md) for the optional `pty` and `preview` features, single-use attachment tickets, stream controls and isolated guest port policy. Both are off by default.

## Files, snapshots and migration

| Request | Inputs and result |
| --- | --- |
| `POST /volumes` | `{"name":"project"}` creates a stopped workspace. |
| `GET /volumes` and `GET /volumes/{id}` | Name, ID, state, creation time, last backup, pending changes and errors when present. |
| `POST /volumes/{id}/wake` or `/stop` | Wake checks the runner. Stop preserves data. Jobs wake the volume on demand. |
| `GET /volumes/{id}/files` | Items contain relative `path` and byte `size`. |
| `PUT /volumes/{id}/file?path=src%2Fapp.go` | Send raw bytes, up to 16 MiB. Returns path and size. |
| `GET /volumes/{id}/file?path=src%2Fapp.go` | Binary attachment. Discard incomplete downloads. |
| `POST /volumes/{id}/snapshots` | Returns 201 only after reading back the encrypted snapshot. |
| `GET /snapshots` | ID, source volume ID, creation time and automatic flag. Optional readback fields include `generation`, `stateRevision`, `sha256`, `verifiedAt` and `invalid`. A failed check overrides an earlier successful one. |
| `POST /snapshots/{id}/restore` | `{"name":"restored"}`. Always creates a new volume. An admin may supply an externally retained snapshot ID on a fresh server. |
| `GET /volumes/{id}/export` | Portable encrypted attachment. |
| `POST /volumes/import?name=copy` | Raw encrypted export. Use the same recovery key. Returns a new volume. |
| `POST /volumes/{id}/delete` or `POST /snapshots/{id}/delete` | Administrator supplies `{"confirm":"exact_resource_id"}`. A volume must be stopped. Snapshots survive volume deletion. |

A volume in `busy` or `recovery` cannot be mounted elsewhere. Deletion first renames the whole workspace out of reach, then reclaims its files. If `deletePending` is true after a storage error, repair storage and restart. An untouched workspace remains stopped. A detached workspace stays inaccessible until cleanup completes. Conflicting operations yield 409. Use regular files and directories. Symbolic links, hard links, special files, path traversal and cross-device entries are unsupported. Limits include 100,000 entries and 64 levels. See [portable archive](archive.md).

## Device access and operations

An administrator may issue a device token with `POST /credentials` and `{"name":"build","ttlSeconds":3600,"volumeId":"vol_..."}`. Valid lifetimes are 60 through 2,592,000 seconds. Only one response contains the token. List metadata with `GET /credentials`. Revoke with `POST /credentials/{id}/revoke`. The next request rechecks authority. Revoking does not undo commands already admitted.

A scoped token can access the specified workspace, execute jobs there, read files and export backups. It cannot create additional volumes, restore into another volume or start a disposable job. An unscoped token shares this installation’s jobs and workspaces. Both lack destructive volume or snapshot deletion and credential administration.

To pair a new device, anonymously `POST /pairing/start` with `{}` and JSON content type. Display `code`, keep `verifier` in memory and respect `expiresAt`. An administrator verifies the device and sends `POST /pairing/approve` with the code plus the credential fields and a normal idempotency key. The device anonymously posts `{"verifier":"..."}` as JSON to `/pairing/poll` every two seconds. Pending returns 202. A 200 response delivers the token once. Expiry or reuse returns 410. Pending challenges expire in five minutes or on server restart.

Admin-only `GET /usage` returns cumulative completed, successful and interrupted job counts, wall milliseconds, allocated vCPU milliseconds, active and cleanup counts, pending volume changes, backup warnings, mount status and the admission pause flag. Interrupted work with unknown duration is counted separately. These counters are operational estimates. Keep invoices and pricing decisions outside this service.

During an operator-requested whole-service checkpoint, authenticated new writes can receive HTTP 429 `checkpoint_busy` with `Retry-After` and no operation ID. The rejection leaves the original key unused. A matching existing receipt is checked first. Reads and administrator device revocation remain available. Existing jobs may be canceled while draining. During copying, the service may accept file uploads and conditional saves on individually isolated workspaces. A successful save and its receipt belong to the live service only. Both are outside the recovery point currently being copied. Never automatically replay an uncertain write.

When present, `usage.operator.checkpointPhase` is `draining` or `copying` and `admissionPaused` is true. This indicates paused admission for new jobs. It cannot predict whether a particular file is writable. A pause can also have other causes. Optional `operator.checkpoint` timing counters, `lastCheckpointFailed` and `lastCheckpointPoint` describe full-service requests in this process only. The point records the latest verified capture time. Copy completion can occur later. Failed copies leave it unchanged. Keep the local operator's generation report separately for recovery.
