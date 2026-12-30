<!-- SPDX-License-Identifier: Apache-2.0 -->

# HTTP v1 guest terminals and local preview

These extensions are independently disabled by default. Check the authenticated `GET /v1/info` response for `runnerReady` and the relevant entry in `features`. Keep the existing [line terminal](README.md#tasks-and-interactive-access) available when `pty` is missing or cannot start. A line shell and a PTY are separate processes. Never replay input from one into the other.

## Access and recovery

All management routes below use POST, `Content-Type: application/json`, a valid v1 Bearer credential and exactly one `Origin` matching the server's scheme and authority. Use same-origin browser fetch with redirects disabled and a same-origin referrer policy. Nonbrowser clients must send Origin explicitly. Use direct TLS or local loopback HTTP. Query parameters, upgrades, cross-site requests and missing or opaque origins are rejected.

Only the running job's creator, an administrator or a device scoped to the job's volume may attach. The server checks the current grant and job on each request. A revoked or expired credential loses access to active streams and previews. A disconnect leaves the job running. Cancellation, deadline, job exit and shutdown terminate access. Stopping or restarting the server invalidates all pending tickets.

Use a fresh [idempotency key](README.md#recover-a-mutation) for each ticket request and each explicit preview revocation. The operation receipt is durable. The secret is delivered once. Replaying a successful issuance returns 409 `ticket_already_issued`. Resolve a lost response by checking the operation first. A ticket expires within 30 seconds, capped by job and credential deadlines. Never put tickets, control values, authorization headers or terminal data in logs, storage, telemetry or URLs.

## Interactive guest terminal

Enable `sandboxd -pty` with a local Linux Docker Engine supporting API v1.44 and an image with `/bin/sh`. No host PTY, external Go library or WebSocket is needed. The management page's existing same-origin connection policy is sufficient.

### Request a ticket

`POST /v1/jobs/{id}/pty-sessions` accepts `{"cols":80,"rows":24}`. Both dimensions are required integers from 1 through 500. A 201 response includes `sessionId`, `ticket` and `expiresAt` (UTC). Issuance does not launch a shell. At most four unused tickets can be outstanding for the job.

### Attach and read

`POST /v1/jobs/{id}/pty-sessions/{sessionId}/stream` takes `{"ticket":"…","cursor":0}` with the original credential and origin. Omit the idempotency key. Exchange consumes the ticket atomically. Only one connection holds input ownership per job. The first authorized exchange starts the guest shell. Later connections reuse that shell and its byte history. Exiting the shell ends it for this job.

Read the 200 `application/x-ndjson` response incrementally. Each newline ends one JSON object. Network chunks may split or combine records. Disable proxy buffering.

| Frame | Meaning |
| --- | --- |
| `{"type":"ready","cursor":0,"control":"…"}` | Keep the control value only in this connection's memory. Input starts at sequence 1. |
| `{"type":"data","cursor":3,"data":"54yr","truncated":false}` | Standard Base64 guest bytes. Pass bytes directly to the terminal emulator, preserving split UTF-8 sequences. Advance only after applying the frame. |
| `{"type":"heartbeat","cursor":3}` | Idle keepalive, sent about every ten seconds. |
| `{"type":"closed","cursor":3,"reason":"exit"}` | Stop accepting input. The shell or its backend connection has ended. Check the job separately. |
| `{"type":"closed","cursor":3,"reason":"resync"}` | The reader fell behind or reached the ten-minute stream limit. Recheck access and request a new ticket using the last applied cursor. |

The cursor is a byte offset starting at zero. History is bounded by the smaller of the configured job output limit and 1 MiB. A future cursor is invalid. A cursor before retained history returns the available suffix with `truncated: true` on the first data frame. Reset the emulator and mark the gap. Output frames contain at most 16 KiB before Base64 encoding. A blocked write has a three-second deadline. A disconnect, expiry or cancellation can end the stream without a final frame. Recheck the job and authorization before reconnecting. Never resubmit unconfirmed input.

### Control the attached shell

`POST /v1/jobs/{id}/pty-sessions/{sessionId}/control` uses the active stream's control value and the same Bearer credential and origin. Serialize these requests. A strictly increasing sequence shared by all controls replaces durable per-keystroke receipts. Omit the idempotency key.

| Example body | Action |
| --- | --- |
| `{"type":"input","seq":1,"control":"…","data":"Aw=="}` | Send 1–4096 raw bytes in standard Base64, here Ctrl+C. No newline is added. |
| `{"type":"resize","seq":2,"control":"…","cols":100,"rows":32}` | Resize the guest TTY using the original dimension limits. |
| `{"type":"detach","seq":3,"control":"…"}` | Release ownership. Closing the stream also detaches. |

A 200 response such as `{"accepted":true,"seq":1}` confirms admission only. The server bounds pending controls at eight per shell. Detached clients' queued controls may be dropped. The job and shell keep their deadlines. Control values expire on detach.

| Response | Recovery |
| --- | --- |
| 400 `invalid_request` | Check dimensions, Base64, cursor and payload limits. |
| 401, 403, 404 | Revalidate the identity, origin and visible job. |
| 409 `pty_busy` or `pty_sequence` | Release the existing owner or reconcile the active stream. Never automatically repeat input. |
| 409 `finished` or `pty_closed` | Stop sending input and check the job. |
| 410 `pty_expired` | Discard stale attachment secrets. |
| 429 `pty_limit` or `pty_backpressure` | Wait for ticket expiry or the guest to drain. A rejected control does not consume its sequence number. |
| 503 `pty_unavailable` | Check the image, Docker and the job. Offer the line terminal independently. |

## Restricted local preview

For a browser on the Linux server, enable a separate listener and an explicit guest port allowlist together.

```sh
sandboxd -listen 127.0.0.1:7460 -preview-listen 127.0.0.2:7461 -preview-ports 3000,8080
```

Use these distinct loopback IP addresses, plain local HTTP and a dedicated preview origin. Keep both listeners private. The preview port and each of up to 16 distinct guest ports must be in 1024–65535. Use an image with `/bin/busybox` providing `timeout` and `nc`. The authenticated info response includes `preview` in `features` and the allowed integers in `previewPorts`.

1. `POST /v1/jobs/{id}/previews` with `{"port":3000}` returns 201 with `previewId`, `url`, `port`, `ticket` and `expiresAt`. The preview ID is the operation's resource ID. Unlisted ports get 403 `port_denied`. There is one outstanding or active view per job. A competing request gets 409 `preview_busy`.
2. Open the returned URL in a new window on a user gesture. It contains only the opaque ID. The server-generated bootstrap saves its opener reference, immediately disowns the opener and signals `sandbox-preview-ready` using the exact original management origin. The management page must verify the popup window, exact preview origin and message value before sending `popup.postMessage({ticket}, previewOrigin)` once. Remove the listener on success, expiry or cancellation. Never use a wildcard target. Do not pass management credentials to that window.
3. The bootstrap posts the ticket once to the same preview URL as a form. A nonbrowser consumer can POST directly to that URL with the **preview origin** in `Origin`, `Content-Type: application/x-www-form-urlencoded` and `ticket=…` as the entire body. Send no Bearer token or cookies. Only the preview site handles this exchange. Expired or spent tickets return 404.
4. To cancel an outstanding or in-flight preview, the issuing credential or an administrator sends `POST /v1/jobs/{id}/previews/revoke` with `{"previewId":"…"}` on the management origin. Success returns `{"revoked":true}`. Revocation cannot recall bytes already delivered.

A view fetches exactly one `GET /` on the running guest's own loopback. The guest receives a fixed request without browser headers or credentials. The fetch is bounded to five seconds, a 16 KiB header budget and a 1 MiB UTF-8 body. Only HTTP 200 HTML, plain text and JSON are eligible. Failure returns 502 `preview_unavailable`. The server strips guest headers and applies a sandboxed response policy that blocks scripts, forms, embedding and subresources. This is a static view. There are no user-selected addresses, redirects, upgrade connections or public forwarding rules.

Neither extension changes the job's `network: "none"` policy. The optional [verified input](templates.md#verified-input) is fetched by the service before guest execution and gives neither channel a network route. Disable either capability by removing its flags and restarting after draining active jobs. No data migration is needed.
