<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Reconcile a single-host soak journal offline

Use Node 24 on Unix with a private, immutable copy of the original [load exercise](soak.md) output. The auditor reads local files with Node built-ins. It needs no SDK build, service, tokens, signing material or network. Keep the journal, report and evidence packet private. Never pass a target configuration or a credential file.

```sh
node scripts/audit-soak.mjs --samples "$review_dir/samples.jsonl"
node scripts/audit-soak.mjs --samples "$review_dir/samples.jsonl" \
  --operations "$review_dir/operations.json"
node scripts/audit-soak.mjs --rehearsal "$private/rehearsal.jsonl"
node --test scripts/audit-soak.test.mjs
```

A single positional journal path also works. Exit 0 means the requested reconciliation passed. Inspect the one-line JSON on stdout. For a scheduled run, `qualifying: true` means the recorded single-host load checks passed. Only non-continuous 24- and 48-hour profiles with a UTC `started` row immediately after `ready` can qualify. The continuous 72-hour profile has different requirements.

The `--rehearsal` flag accepts only 15–900 second profiles with a 15-second drain. Older rehearsals without `started` use the first phase timestamp minus its offset. A successful rehearsal always returns `qualifying: false`, `reasons: ["short_rehearsal"]` and an empty `hours` array. Operations comparison is disabled for rehearsals.

Exit 1 indicates an input, evidence or comparison failure. Inspect `reasons`, `source` and `rows` when present. The row count includes a decoded row that failed validation. Parsing can stop before the next row is counted. Diagnostics omit paths, raw text, identifiers and exception messages. The report gives the lowercase SHA-256 of the exact journal bytes in `sha256` after a complete read, and `operationsSha256` after a successful comparison. A null digest means the journal read did not finish. Preserve the original bytes, investigate mismatches against private service records and repeat the exercise separately if evidence is incomplete. Never repair or concatenate journals.

## What the auditor reconstructs

- Check contiguous row and submission numbers and nondecreasing UTC and offset clocks. The UTC origin plus whole-hour offsets determines each `start`. Phase boundaries come from the schedule. Check the rounded-up 70% steady target and five-minute peak against phase starts, samples and summaries. A scheduled phase needs a valid submission and a usage sample reaching its target. The short profile can finish a phase with holds alone.
- Match interleaved uncertainty, admission and result events to each original submission, even across phase boundaries. Enforce the global 12/5/2/1 workload cycle and hourly timeout and cancellation. Count short, I/O and long attempts in `valid`, including refusals. Count their refusals and mismatches in `platformErrors`. The combined fraction must be strictly below 0.1%. Expected outcomes, holds and probes are separate. Unknown outcomes, missing cleanup, unsafe controls and unfinished requests fail reconciliation.
- Require a full sample backed by live acknowledged holds and exactly one excess probe per peak. Only HTTP 429 with `concurrency_limit` on that probe counts. A normal job refused with `checkpoint_busy` counts as a rejection and platform failure. Check checkpoint deltas and final state against the observations. Historical checkpoint errors alone are allowed. Observed failures and resets require investigation.
- Rebuild phase counts, observed occupancy, cleanup maximum, throughput and admission and elapsed percentiles. Compare them with the phase rows in order and check all aggregate job counters against the successful end row. Require drain controls and a clean final observation after the deadline. `drainSeconds` measures completed whole seconds from scheduled load stop to the final usage read. Zero `unexplained` covers journal-visible outstanding work only.
- With `--operations`, compare capacity, ordered [Hour records](../internal/evidence/operations.go), drain seconds and explicit zero unexplained work. UTC starts may omit trailing fractional zeros. Other Operations measurements need independent review. The output is a partial projection. Never replace a full operations report with it.

## Bounds and review limits

Use regular files with no final symlink. The auditor reads up to 128 GiB of compact UTF-8 JSONL in 64 KiB chunks, with a 16 KiB limit per LF-terminated record. Keep the producer's JSON encoding. Operations JSON is limited to 1 MiB and may contain formatting whitespace. Duplicate keys, lossy numeric encodings and missing final journal newlines fail. State is bounded by 96 phases, 129 active attempts and fixed integer-millisecond histograms. Job hashes are checked for simultaneous reuse only.

The auditor allows two seconds of wall-clock skew against measured offsets, six seconds for control reads and phase startup, one second of polling jitter beyond the producer's interval, and 60 seconds per job including scheduling margin. A clock step, long stall or missing sample can require manual investigation even when the producer reports success. Probe timing is rounded, and the journal omits internal hold revisions and exact sync delays. Occupancy samples cannot establish uninterrupted utilization.

Keep the [signed operational review](README.md#history-profile-and-signed-operational-evidence) separate. Compare file hashes with the independently authenticated packet. This tool makes no signature, provenance, environment, sustainable capacity, external cleanup, storage, recovery, rollback or release decision. It cannot detect a consistently fabricated log. A 48-hour stream covers only one host. Multi-node, organizational and failover exercises still require separate evidence.
