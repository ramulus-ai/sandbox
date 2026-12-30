<!-- SPDX-License-Identifier: Apache-2.0 -->

# Conditional file access

Use this [HTTP v1](README.md) extension when `GET /v1/info` includes `file-revisions` in `features`. Both methods require an active Bearer credential with access to the volume. Encode the volume ID as one URL segment and the relative path as one query value. Supply exactly one `path` and no other query parameters.

## Read a revision

`GET /v1/volumes/{id}/file-revision?path=src%2Fapp.js` returns a `200` binary attachment with `Content-Length` and one strong `ETag`. Keep the exact tag, including both quotes, together with the full bytes, server, volume ID and path. Discard an incomplete transfer. A missing file returns 404.

The tag is opaque. It changes on replacement, including a legacy upload, and all earlier tags for a volume expire when a job gains access. Even a failed or canceled process may have written data. An imported or restored volume has a different ID and requires a fresh read. Ignore the optional internal `fileEpoch` on a volume. Only the file response supplies a usable validator.

## Create or replace

Send raw bytes up to 16 MiB with `PUT` to the same URL. Use one new `Idempotency-Key` per confirmed edit and exactly one condition.

| Intent | Header | Required state |
| --- | --- | --- |
| Create, including Save As | `If-None-Match: *` | The file is absent |
| Replace | `If-Match: "opaque-tag-from-read"` | The file exists at the exact revision read |

A successful write returns `200`, `X-Operation-Id`, the new `ETag` and a JSON object. The decoded `etag` string equals the complete quoted header value. For example, a three-byte write could return

```json
{"path":"src/app.js","size":3,"etag":"\"new-opaque-tag\""}
```

The server reserves the volume, stages and verifies the upload on its filesystem, checks the target again and publishes through one atomic rename. Create uses a no-replace operation even when a parent is missing. Regular-file, permission and quota rules remain in effect. A save marks the volume as changed. Check snapshot status separately.

| Status and code | Client action |
| --- | --- |
| 400 `invalid_request` | Supply one supported condition. Weak tags, lists, duplicate headers and `If-Match: *` are invalid. |
| 409 `busy` | Keep the draft. Refresh the job or volume state before asking to save again. |
| 412 `precondition_failed` | Keep the draft. Read the current file, then compare, merge or choose a different path. |
| 413 `too_large` or `volume_limit` | Reduce the transfer or free volume capacity. |
| 428 `precondition_required` | Read a revision for replacement or explicitly choose create-only. |
| 503 `unknown_outcome` | Reconcile the operation and read the current file before making another change. |

The operation action is `file.revise`. Its fingerprint includes the volume, decoded path, bytes and condition. A changed condition under the same key gives 409 `key_conflict`. An identical authorized replay returns the original admission and original tag, even after a later save. Follow [mutation recovery](README.md#recover-a-mutation) for a lost response or `pending` receipt.

## Compatibility

The server withholds this feature when started with `-disable-file-revisions` or when exclusive creation is unavailable on the volume filesystem. Disabled endpoints return 404. An older service still supports viewing and explicit manual upload via `/file`. That upload can overwrite changes made after a read. Never automatically retry a conflict, disabled feature or uncertain result through the unconditional endpoint.
