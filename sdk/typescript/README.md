<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sandbox TypeScript SDK

Use this independent Apache-2.0 ESM package with Node 24 or a modern browser. The only runtime dependencies are the public Sandbox contracts and Zod. The client uses native fetch and Web Streams. No server internals, DOM, state store or UI framework are required.

## Start and reconnect

```ts
import { SandboxClient, Unconfirmed } from "@sandbox/sdk"

const client = new SandboxClient(token, { baseUrl })
try {
  const info = await client.info()
  if (!info.runnerReady) throw new Error("Runner unavailable")
  const job = await client.run({ command: ["echo", "ready"], timeoutSeconds: 30 })
  const report = await client.wait(job.id, { signal })
  if (report.state !== "succeeded" || report.exitCode !== 0 || !report.cleanup) {
    throw new Error("Inspect the job and cleanup state")
  }
} catch (error) {
  if (!(error instanceof Unconfirmed)) throw error
  const receipt = await client.recover(error)
  if (receipt?.action === "job.start" && receipt.resourceId) {
    await client.wait(receipt.resourceId, { signal })
  } else {
    throw error
  }
} finally {
  client.close()
}
```

Use one client per endpoint, credential, project and authorization scope. Browser requests stay on the current origin. Node defaults to `http://127.0.0.1:7460`. Credentials and pairing require TLS outside loopback. Requests omit cookies by default, reject redirects and bypass HTTP caches. The `expired` option receives a sign-out notification on identity loss. Call `close()` when switching identity to abort operations and erase client projections. Callers must discard their own references and drafts too.

### Public operations

| Domain      | Methods                                                                            |
| ----------- | ---------------------------------------------------------------------------------- |
| Discovery   | `info`, `usage`, `templates`                                                       |
| Workspaces  | `volumes`, `volume`, `create`, `wake`, `stop`, `removeVolume`                      |
| Files       | `files`, `download`, `upload`, `readFile`, `writeFile`                             |
| Jobs        | `jobs()`, `job`, `run`, `runTemplate`, `wait`, `cancel`                            |
| Interactive | `terminal`, `writeTerminal`, `openPty`, `preview`, `revokePreview`                 |
| Recovery    | `snapshots`, `backup`, `restore`, `removeSnapshot`, `exportVolume`, `importVolume` |
| Receipts    | `operations()`, `operation`, `byKey`, `recover`, `retry`                           |
| Access      | `credentials`, `issue`, `approve`, `revoke`, standalone `pairDevice`               |
| Projections | `read`, `peek`, `inspect`, `subscribe`, `invalidate`, `setVisible`, `watchProject` |

The grouped methods `jobs.start/get/wait/cancel` and `operations.get/byKey` use the same implementations. Inputs follow the public [HTTP protocol](../../api/README.md). Read options include an optional AbortSignal and `force: true` for fresh projected data. Canceling a wait releases local work only. Use `cancel(id)` for a remote cancellation, then read the final report and verify cleanup. The default wait deadline is ten minutes with five consecutive transient failures allowed. A request for a current report can be resumed later by ID.

### Admission and recovery

Each write uses one generated key or the caller's `{ key, signal }` options. The synchronous `track(phase, receipt)` callback receives scoped identifiers before dispatch and again on acceptance, rejection or uncertainty. Keep necessary recovery metadata private and scoped. The SDK never persists request contents. Automation can use `newKey()` and save it before submission as in the [CI example](../../examples/typescript/src/ci.ts).

```ts
import { admit } from "@sandbox/sdk"

const result = await admit((options) => client.create("example", options))
if (result.kind === "unknown") {
  const operation = await client.recover(result)
  // Keep an unresolved receipt available for manual review.
}
```

- Direct write methods return the value on acceptance. A definitive error exposes `APIError.status`, `code`, optional `operationId` and `retryAfterMs`. The `admit` helper converts a single attempted write into an accepted, rejected or unknown result. Validation and pre-dispatch failures still throw.
- A lost response, unparseable admission, timeout, pending operation or ambiguous server failure raises `Unconfirmed`. Recovery issues GETs using the operation identifier when known and the original key otherwise. It uses jittered backoff up to 15 seconds over a maximum of two minutes. An inconclusive 404 leaves the operation unresolved. `undefined` means that the deadline elapsed.
- `retry(error)` accepts only the original in-memory exception on the same live client. It uses the original bytes, condition headers and key. A user must explicitly choose this action. Secret delivery, approval, PTY and terminal input cannot use it. After loss of a credential delivery, find the credential through its receipt and revoke it before issuing another. Never log keys, tickets, commands, files or outputs.
- Use `pairDevice(signal, (code, expiresAt) => display(code, expiresAt), { baseUrl })` on the requesting device. Only the displayed code and expiry are shared while waiting. The verifier is sent anonymously in the request body every two seconds. A lost poll ends the challenge locally. Keep the returned token private. The approval side uses `approve(code, name, ttlSeconds, volumeId)` and receives metadata only.

### Files and interactive access

Use `isValidName(value)` to validate a workspace or device name before submission. Leading and trailing whitespace, control characters, empty names and names over 120 UTF-8 bytes fail validation.

The server holds a volume lease during reads. When directory refresh and file preview overlap, `files`, `download` and `readFile` can receive HTTP 409 with code `busy`. These GETs wait 80 ms and then 240 ms for up to two more attempts. A longer Retry-After, cancellation, client shutdown, another error or a third conflict stops this sequence. Writes and terminal input do not use these retries.

`download` and `exportVolume` return complete Blobs. The caller must provision memory for the attachment. Use the Go streaming client for transfers too large to hold in memory. `upload(id, path, blob)` is the legacy unconditional PUT. Confirm replacement with the user. Ask for exact ID confirmation before either deletion method.

With `file-revisions`, use `readFile(id, path)` to get `{ blob, etag }`. Call `writeFile(id, path, blob, etag)` to replace that version, or pass `null` for create-only. On 412 preserve the draft and compare it with a fresh read. The client never downgrades to unconditional PUT. `runTemplate` accepts the exact advertised version and limits and returns the normal job admission. Filter the listing by `volumeIds`. When a template specifies `inputSHA256`, check `template-fetch`, display the download size, and pass the digest only after selection. Do not add a URL or silently repeat a failed fetch. See [verified inputs](../../api/templates.md#verified-input).

`TerminalDecoder.append(frame)` decodes split UTF-8 chunks using the returned byte cursor. Show a gap when `frame.truncated` is true. The optional PTY uses `openPty(id, { cols, rows, cursor, signal, onData })`. Await rendering inside `onData(bytes, frame)` for backpressure. Use `input`, `resize`, `close` and `closed` on the returned session. Each session serializes at most 32 outstanding control calls. A reconnect creates a new ticket and starts from the last rendered cursor. Never replay uncertain input.

Preview grants are single-use. Only open the returned isolated loopback URL in response to user input. Check the exact popup source, origin and ready message before passing its ticket to that origin. Call `revokePreview(jobId, previewId)` to revoke a grant.

### Session data and project streams

`peek(key)` is a synchronous stable snapshot for external-store subscribers. `inspect(key)` also returns freshness, error and last confirmation time. Call `read(key)` to begin a read and `subscribe(key, listener, signal?)` to observe it. Use a collection name such as `"jobs"` or a tuple such as `["job", id]`. Concurrent reads share a request until all readers and observers depart. Observed data refreshes after 15 seconds and on invalidation. Inactive entries expire after five minutes, with at most 100 cold entries. Call `setVisible(false)` when hidden. Revalidate identity first on reconnect, then recover outstanding receipts and refresh affected keys.

For a standalone device advertising `device-check`, `client.checkAccess({ signal })` makes a bodyless HEAD request to the info endpoint. It leaves cached readiness untouched and closes the session on 401. The Workbench checks every four seconds while visible and online, and on foreground restoration. It skips this check for administrators, team sessions and older servers. Network loss retains the draft.

For an authorized project with event access, supply its `projectId` and a scoped bearer token. Browser session clients use an empty token plus `{ projectId, session: true }` and a CSRF token for authenticated writes. Mount one `watchProject({ signal, onStatus, visibleRunIds })` per project and subscribe to `"projection"`. The watcher starts with the authorized summary and resumes fetch SSE using `Last-Event-ID`. A cursor gap, overflow or 410 forces a fresh snapshot. Scope changes clear the session. Unavailable streams use bounded HTTP event pages or visible active-run reads when pages are unsupported. Reconnection stops fallback reads. Abort the watcher on unmount, and close the whole client on logout or project change.

Build contracts first, then run `pnpm --filter @sandbox/sdk build`, `pnpm --filter @sandbox/sdk typecheck` and `pnpm --filter @sandbox/sdk test`. The [examples](../../examples/typescript/README.md) include a clean package consumption check.

## Project queue

Use `client.queue.projects({ cursor, signal })` to list the authorized projects. Follow `nextCursor` while present and bind a fresh client to the selected project and authorization revision. A bearer account can see only its own authorized scope. For a browser session supply `session: true` and the current CSRF token. Keep credentials out of URLs and logs.

```ts
const scoped = new SandboxClient(token, {
  baseUrl,
  projectId: project.projectId,
  authzVersion: project.authzVersion,
})
try {
  const run = await scoped.queue.submit({ command: ["echo", "hello"], queueSeconds: 30 })
  const current = await scoped.queue.get(run.runId)
  if (stopRequested && current.canCancel !== false && ["queued", "assigned", "running"].includes(current.state)) {
    await scoped.queue.cancel(current.runId, current.revision)
  }
  const usage = await scoped.queue.usage()
} finally {
  scoped.close()
}
```

Use `client.queue.list({ cursor, signal })` for up to 100 runs in the selected project. Start with the optional `nextRunCursor` of a project projection or omit the cursor for a fresh first page. Follow each page's `nextCursor` until absent. A caller watching a project can subscribe to `["runPage", cursor]` and read that key to share history updates. The active feed updates the subscribed page in place, caps the newest list at 100 entries and revalidates history on a new snapshot. A queued run has a server deadline and may have a placement reason. Treat unknown reasons as pending assignment. Older servers can omit cancellation hints and history cursors.

The example assumes the required run and usage permissions. Check the advertised `queue` capability. Submission returns an admission, and cancellation returns its own operation ID. A subsequent run read carries the original admission ID. Preserve the decimal revision string, including values above JavaScript's safe integer range. On HTTP 412, read the latest run and ask whether the new state still warrants cancellation. Confirm the terminal state and cleanup before releasing resources.

Apply the same receipt tracking and recovery rules as for other writes. If a response is uncertain, call `client.recover(error)` while the client is open and read the resulting `resourceId` with `client.queue.get`. Keep the original identity, authorization revision and receipt reference for recovery across a restart. Never replay a submission to discover its status. See the [two-project caller](../../scripts/soak-team.mjs) for a complete bounded example.
