<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sandbox HTTP contracts

This Apache-2.0 package validates public Sandbox payloads with Zod Mini. It exports ESM and TypeScript declarations. It runs in a browser under the management page's script policy and in Node without the Workbench or server.

```ts
import { jobRequest, jobSchema, jobState } from "@sandbox/contracts"

const request = jobRequest.parse({ command: ["echo", "a b", ""] })
const job = jobSchema.parse(await response.json())
const recognized = jobState.safeParse(job.state).success
```

## Wire compatibility

- Send the parsed request object. Strict request schemas reject extra fields. Job limits are positive integers with a 32 MiB memory floor. The SDK checks the server ceilings and the UTF-8 size of the complete request.
- Response schemas discard unrecognized properties and preserve unknown state strings. Consult `jobState`, `volumeState` and `operationState` before enabling state-dependent actions. Unknown features confer no capability. A legacy unscoped `info` may contain an empty `volumeId`.
- The shared [v1 vectors](samples/v1.json) include old requests, optional extensions, errors, empty arguments, binary terminal output and byte limits. [HTTP v1](../README.md) defines compatibility with existing Go clients. `terminalSchema` validates Base64, byte cursors and gap indicators. File uploads use the transport's raw body and a 16 MiB limit.
- `file-revisions` requires a quoted strong ETag from the revision endpoint. The PUT request includes exactly one precondition. A successful reply includes the new tag in the JSON file metadata and the response header. `templates` accepts only a template identifier, exact version, destination volume and optional resource limits.
- PTY frames and control requests have separate schemas. Tickets, control strings and one-time credentials are sensitive, even in decoded objects. Keep raw responses and validation exceptions out of diagnostics.
- Optional whole-service checkpoint status on `usage.operator` describes the current process. Keep unknown phase strings inert and preserve the separate verification time for each volume.
- The project projection contains an authorization version and opaque cursor plus the authorized run and node summaries. Usage is optional. `changeSchema` carries metadata only. `eventPageSchema` bounds HTTP fallback pages at 100 changes. Compare resource revisions as decimal strings using `compareRevision`. Compare cursors only for equality.

## Local checks

From the Sandbox repository root with workspace dependencies installed, run the following checks.

```sh
pnpm --filter @sandbox/contracts build
pnpm --filter @sandbox/contracts typecheck
pnpm --filter @sandbox/contracts test
go test ./api/contracts
```

The Go test serves the shared vectors over an isolated loopback HTTP connection and exercises the public Go SDK. See the [TypeScript examples](../../examples/typescript/README.md) for the offline consumer check.

## Project queue

`projectPageSchema` decodes each project's organization, permissions, roles, volume and backup grants, revision, authorization version and optional page cursor. `queuedRequest` extends the strict job request with an optional integer `queueSeconds` between 1 and 86,400. Keep the queue deadline separate from the execution timeout. Use `runSchema` for admission, cancellation and current state and `projectUsageSchema` for budget reads. The cancellation response carries its own operation ID. A run lookup retains the original submission ID. Compare decimal revisions as strings with `compareRevision` and send the exact quoted precondition.

## Team run pages

Project projections may include `nextRunCursor` after the first 100 visible runs. Pass this opaque value to `GET /v2/projects/{projectId}/runs`. The read returns `items` and optional `nextCursor`. Each read can include a per-run `canCancel` boolean. A true value is an action hint, and the server checks scope and revision on write. A queued `reason` is extensible and can change while the run stays queued. Show a neutral message for unknown codes. Keep the original submission receipt distinct from subsequent reads.
