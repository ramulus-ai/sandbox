<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Offline shared hosting review

Keep hosting paused while collecting evidence. This Node 24 tool reads a frozen, sanitized pack and a separately trusted target. Run it from the repository root on a trusted offline host with an accurate clock. Keep `scripts/settlement.mjs`, `scripts/ledger-stream.mjs` and `scripts/ledger-index.mjs` alongside the checker. The regression tests also use the [cost comparison workspace](costs.md) to generate a synthetic report.

```sh
node scripts/review-hosting.mjs trusted-target.json evidence-pack
node --test scripts/review-hosting.test.mjs
```

Exit 2 identifies the first blocked section in `blockedAt`. Check the inventory for `pack`, the pinned identities and dates for `target`, or the named record and its original evidence. Fix the cause, repeat affected trials and obtain fresh reviews of the changed pack. Exit 0 means the checks found a complete submission for a human decision. The result always leaves hosting, signing and billing unauthorized. Never wire the exit status to activation, a scheduler approval or a release job.

## Prepare the target outside the pack

An independent custodian must verify the candidate binaries, full source revision, image provenance, current reviewer keys and conflicts of interest against authoritative records. Keep this file outside the submitter's control. Require one canonical ID per person, an exhaustive contributor and operator list, and four distinct human reviewers. The security reviewer must be independent of the authors, operators and evidence preparers. Include every preparer in the operator list. Verify organizational independence and current key ownership in person or through your established review process.

Use the following exact fields for version 1. See the [test fixture](../scripts/review-hosting.test.mjs) for a complete executable example with ephemeral keys and fabricated observations.

- `version` is 1. Pin `organizationId`, `projectId`, `region`, `environment`, `generation` (data generation), `scopeRef` (restricted service scope), `workloadRef`, `peakSlots`, `retentionDays`, `currency` and `deployment` (`zeroWarm` or `cappedWarm`). List exactly two distinct failure domains in `domains`.
- When using an [operator capture](team-operator.md#export-two-usage-windows), pin an additional `origin` object with `deploymentId` and `poolId` in the trusted target. The checker requires the same origin, a completed window by the read time and agreement between independently observed and reported successes. Every posting and duplicate must exist by that read. For inline inputs omit `origin` on both sides.
- `revision` is a full lowercase 40 or 64 digit hex revision. `buildDigest` and `imageDigest` use `sha256:` followed by 64 lowercase hex digits. A changed scope, configuration, storage layout, generation or build requires a new target and new evidence.
- Set `since` and `expires` to the permitted observation and review interval. Choose the shortest valid interval. This checker caps it at 90 days. All times are UTC ISO strings with milliseconds. All observations must finish before signing and all signatures must exist by the current time.
- `contributors` and `operators` are nonempty ID arrays. `reviewers` maps each of `security`, `capacity`, `recovery` and `settlement` to an object with `person` and `publicKey` (Ed25519 public JWK x, unpadded base64url). Keep private keys out of the pack and off the checking host.

Use compact or two-space Node JSON serialization with UTF-8 and LF. Use regular, single-link files. The JSON limit is 16 MiB per file, except for the expanded `costs.json` report which accepts up to 96 MiB. Hash the exact bytes including any final newline. Use lowercase SHA-256 hex without a prefix for file hashes. Use opaque IDs of 1–128 ASCII letters, digits or `_.:-`. Never include secrets, executable commands, paths, customer records or personal details. Store restricted originals separately. Reviewers must inspect those originals and their chain of custody through the referenced evidence system.

## Collect the six common documents

The first five JSON records share the following fields. Set `target` to the trusted file hash and `source` to `observed` only for real measurements. Record `from`, `to`, `operator`, `commandRef`, `toolVersion`, a distinct `samplesRef`, `rollbackRef` and a list of residual risk IDs in `risks`. Preserve failed and unrun checks in `failures` and `unrun`. Both must be empty for a complete submission. Keep injected faults, documented remediation and measured failure counts in their respective records.

1. **security.json** contains the exact `checks` map listed in the fixture. Require real hostile tenant and hardware tests, network denial, preview, cache, storage and deletion separation, readback, provenance, quotas, secret revocation, maintenance, fencing and verified teardown. Require zero `openBlockers`. Each entry in `remediations` identifies an `issue`, its `fixed` time, a later independent `retested` time and a true `passed` result.
2. **capacity.json** records `workloadRef`, `nodes` (at least three), `organizations` (at least two) and at least 72 consecutive `hours`. Each hour records `from`, minimum available `minSlots`, `pendingCleanup`, `total`, non-fault in-capacity `valid` requests, their `platformFailures`, and separate `expected`, `injected` and `unknown` counts. Total equals valid plus expected plus injected with zero unknowns. Maintain published slots throughout and keep aggregate platform failures strictly below 0.1%. End the record exactly ten minutes after submissions stop with `backlogGrowing` false and `unexplainedAtTenMinutes` zero. Inspect raw time series, throughput, queue, start latency, false rejections, backup lag and manual interventions. When using the [team auditor](soak-team.md#reconcile-the-team-journal-offline), compare the raw journal with the hourly counts before requesting signatures.
3. **recovery.json** records `volumeCount` 8, `volumeMiB` 512 each, `receipts` 10000, `maxWriteGapMs` at most 60000 and `keyRecoveryRef`. Record at least three separate `trials` during load, losing each domain in turn and including a busy volume. Require spare and sustained slots in the survivor. Measure from actual loss including detection, backup retrieval, rebuilding, reauthorization, verification and new work. Each combined recovery point must be within five minutes. Single-volume and whole-service recovery must each finish within fifteen minutes after loss, following fencing. Check every trial flag in the fixture, including revoked devices, leases, receipts, pending commands and denied writes after rejoin.
4. **settlement.json** binds `reportHash` to **costs.json**, the sixth file. Supply the unchanged [compare-costs](costs.md) reported output for the selected format. Record `sameSourceReviewed` after checking original detail, zero `unexplained` differences and two independently exported contiguous `windows`. Each includes `from`, `to`, distinct `inventory`, `infrastructure`, `rejected` and `successes` references, unique `sourceIds` for v1 or `sourceCount` for v2, actual `invoiceMicros`, independently verified `rejectedMicros` (including explicit zero) and `cleanSuccesses`. Include the full accounting period and late arrivals in the record interval. Check invoice allocation, reversals, exclusions, duplicate deliveries and original receipt identities independently. A split entry can occur in both windows. The cost simulator provides no platform evidence or billing authority.
5. **controls.json** contains `gates` for admission, storage, isolation, capacity, recovery and settlement. For each, document the target `scopeRef` and distinct `stopRef` and `resumeRef` procedures. Record ordered times for `paused`, a denied probe `denied`, `resumed` and a successful probe `verified`. Confirm `othersUnchanged` and `recoveryAvailable`. Exercise one gate at a time. Keep the affected capability paused on any discrepancy until the owner verifies remediation.

### Recompute each recovery point

Keep each trial inside the observed load period. Start a fresh sequence after the preceding domain has rejoined. Use a separate checkpoint for each loss. Supply its `catalogSha256` and ordered `writes`. Use distinct synthetic bytes and a separate file for each probe on the volume restored by both paths. Preserve the original wall clock, checkpoint metadata and request log in private evidence.

| Field | Measurement |
| --- | --- |
| `issued`, `confirmed`, `readback` | UTC times of the original request, durable acknowledgement and completed pre-loss readback, in order |
| `sha256` | Lowercase SHA-256 of the bytes read before loss, unique within a trial |
| `volumeSha256`, `serviceSha256` | Independent observations of the marker after each restoration. Use the original digest for a match and an empty string for verified absence |

Include a confirmation at or before the combined `point`. Both restored copies must contain every marker confirmed by that point. Markers issued later must be absent from both. Resolve requests that straddle the point and any uncertain read, write or absence before submitting. A null value, missing field, content mismatch or readback reaching the loss time blocks review.

Confirmations must increase. Keep them at most 60,000 ms apart through the actual loss. Compute `maxWriteGapMs` across consecutive confirmations and the final interval to loss in **every** trial. A scheduled request, refusal or timeout supplies no confirmation. Also retain failures and retries in the original record. Do not round a longer measured gap down to fit the limit. Compare the worst recovery point age, individual volume time and service time independently. Older summaries without the underlying observations require new evidence and reviews.

### Check settlement detail before signing

For each period and the combined horizon the checker rebuilds source membership, confirmed amounts and units by meter, and rejected totals from the canonical entries. It also compares combined amounts and units to the selected deployment, including the [separate setup, cleanup and occupied capacity costs](costs.md#comparing-observed-execution-with-modeled-overhead). The independently exported `rejectedMicros` must agree with both the measured and expected rejected totals. The `rejected` reference must match the comparison input's `rejectedRef`. Trace the exclusions to the original records even when the confirmed invoice matches.

Check [storage quantities](costs.md#exact-storage-quantities) in both windows and in the combined report. The checker reconstructs the integer byte-milliseconds from individual numeric postings, including reversals. It rejects loss of one byte-millisecond, a large JSON number or a noncanonical string. Use distinct inventory, invoice, exclusion and success references in each period. Keep the raw ledger, model and review tool from compatible versions together.

Retain historical unknowns. Each needs an exact reversal and a linked correction chain ending in a confirmed measurement for the same resource, run, attempt and meter. Check the evidence for the measured interval and the posting order. A reversal can release a hold while settlement remains blocked. Missing source fields, rejection evidence or unresolved corrections block review. Regenerate older incomplete reports, recheck the independent records and obtain fresh signatures on the updated pack.

## Streaming settlement evidence

A version 2 [comparison](costs.md#stream-two-large-windows) requires the same trusted target format with a pinned `origin`. Include all six JSON documents plus exactly `ledger.ndjson` and `inventory.ndjson`. Use the unchanged version 2 `costs.json`. Each independent `settlement.json` window supplies `sourceCount` in place of `sourceIds`. Keep all four independent references and amounts. The separate inventory carries the complete canonical ID sets. Never include the optional investigation file in the signed pack.

The checker reopens both single-link files, checks the scope, windows, timestamps, lengths and hashes, rebuilds the disk index and reconciles the entire inventory. It checks the alias links, corrections and outstanding unknowns, then recomputes units, charges and exclusions from raw entries for each window and both combined. It also compares the independent counts with the observed clean completions and the selected model. Any unresolved difference blocks the submission. Provide enough private temporary disk for the index. The file, row and delivery limits in the streaming guide also apply to review.

For version 2 obtain signatures on the following exact compact message in place of the version 1 message. Both file hashes are over original bytes including all LF terminators. Appending a blank line or reordering two inventory rows invalidates the pack. Obtain fresh reviews after every change.

```js
JSON.stringify(["sandbox-hosting/v2", targetHash, securityHash, capacityHash,
  recoveryHash, settlementHash, controlsHash, costsHash, ledgerHash,
  inventoryHash, role, person, signedAt, "reviewed"])
```

## Check before requesting reviews

Place only the six data documents and, for version 2, both original streams in a private read-only directory. The optional preflight runs all data checks and reports the ordered SHA-256 digests plus the observed hours, trial and busy counts, confirmed writes, maximum gap, worst recovery point age and worst volume and service restoration times. Inspect each measurement against original evidence. Use a new immutable pack when adding the four independent review receipts. Preserve the exact data bytes, including the last newline.

```sh
node scripts/review-hosting.mjs --preflight trusted-target.json unsigned-data
```

Exit 0 in this mode means `readyForReview`. The unsigned result always has `evidenceComplete: false`. The ordinary command requires ten files for v1 and twelve for v2. Preflight rejects partial sets of receipts and never reads a signing key. It cannot supply approval. A failure identifies the first blocked stage and withholds the measurement summary.

## Verify separate human reviews

The remaining four files are `review-security.json`, `review-capacity.json`, `review-recovery.json` and `review-settlement.json`. Each contains `role`, `person`, `signedAt`, `decision` equal to `reviewed`, and `signature` (unpadded base64url). After examining the complete submission each named human uses an independent signing process to attest to this compact UTF-8 JSON array. Substitute file hashes and receipt values in the exact order shown for v1. Use the [extended message](#streaming-settlement-evidence) for v2.

```js
JSON.stringify(["sandbox-hosting/v1", targetHash, securityHash, capacityHash,
  recoveryHash, settlementHash, controlsHash, costsHash, role, person, signedAt, "reviewed"])
```

Use Ed25519 over those bytes without a trailing newline. The checker only verifies signatures. It emits fixed status fields and never prints inputs. Use a protected immutable directory and trusted parent paths throughout review.

**Outstanding live work** includes independent isolation review, actual hardware and storage testing, the full load and outage exercises, verified restoration and control drills, two real settlement windows, original invoice review and human decisions. Test fixtures and the default cost scenario satisfy none of these. Signatures bind files to pinned keys. They cannot establish that observations are truthful, a key remains uncompromised, two identities belong to different people, or referenced originals match summaries. Recheck these facts and document allowed scope, risks, stop conditions and the final decision separately. Keep hosting disabled if anything remains uncertain.
