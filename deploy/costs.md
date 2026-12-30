<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Compare execution costs and replay two reporting windows

Use Node 24 in the source workspace with the existing `@sandbox/control` dependencies installed. The CLI reads local JSON and writes JSON to standard output. It uses the package's public pricing, window, reconciliation, comparison and admission functions. It does not connect to a database, scheduler, price feed or billing service.

```sh
node scripts/compare-costs.mjs
node scripts/compare-costs.mjs --example > scenario.json
node scripts/compare-costs.mjs --input scenario.json > report.json
node scripts/compare-costs.mjs --input - --strict < scenario.json
node --test scripts/compare-costs.test.mjs
```

The example and default report are deterministic. All prices, revenue, timings, operating hours, capacity, recovery events and source records in the example are **synthetic assumptions**. No live procurement quote, measured failover, infrastructure invoice, settlement or profit claim follows from these numbers.

| Exit | Meaning |
| --- | --- |
| 0 | The requested JSON was produced. With `--strict` the review checklist is also complete. |
| 1 | Invalid options, unreadable input, invalid data, a size limit violation, a conflicting delivery or unsafe arithmetic. |
| 2 | `--strict` produced a report with review blockers. This is the expected result for the default scenario. |

## Fixed workload

The example covers January 1 through January 4, 2026 UTC, in two adjacent 36-hour windows. It models one project with six advertised slots, six additional standby slots, seven days of retention and 60 active workspace-days. Both owned options and the purchased service use the same region, hardware isolation, peak concurrency, recovery targets and workload. Each attempt uses one vCPU, 512 MiB and one second of cleanup.

| Class | Requests | Run time per attempt |
| --- | ---: | ---: |
| Short command | 1,200 | 30 s |
| File I/O | 500 | 120 s |
| Long task | 200 | 3,600 s |
| Expected failure | 100 | 60 s |
| Injected timeout | 8 | 180 s |
| Injected cancellation | 12 | 15 s |

The first 2,000 samples use a 60/25/10/5 mix. The extra 20 injections bring the total to 2,020 requests with 1,900 cleaned successes. An additional unresolved source observation tests reconciliation independently of the modeled jobs.

### Illustrative results

One micro-unit is one millionth of the input currency. The example uses USD. Amounts below are rounded for display. The report retains integer totals.

| Scenario | Total USD | USD per clean success | USD per workspace-day | Idle capacity USD | Labor USD | Mean queue | Labor hours per 1,000 runs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Zero warm | 97.244557 | 0.051181 | 1.6207 | 32.234697 | 37.50 | 550 ms | 0.743 |
| Two warm slots | 101.222701 | 0.053275 | 1.6870 | 32.262233 | 37.50 | 150 ms | 0.743 |
| Third party | 139.235881 | 0.073282 | 2.3206 | 0 | 25.00 | 350 ms | 0.495 |

The modeled two-slot warm pool serves 683 warm starts. It adds 4 USD of pool overhead and reduces modeled queue delay by 400 ms versus zero warm. The delay is an input assumption. Require measured improvement and a cost limit before retaining a pool.

| Utilization scenario | Zero warm USD | Two warm slots USD | Third party USD |
| --- | ---: | ---: | ---: |
| Low, 20% | 90.984046 | 94.975812 | 71.588282 |
| Fixed workload, 53.09% | 97.244557 | 101.222701 | 139.235881 |
| Peak, 100% | 106.120225 | 110.079056 | 235.141405 |

The assumed curves cross at about 30.45% utilization for zero warm and 32.60% for the capped pool. Below those points the assumed third-party cost is lower. Peak projections exhaust slot time before startup overhead. `fitsSlotTime=false` flags that capacity limit. The example's 210 USD revenue is hypothetical. Set `revenueMicros` to `null` to suppress margin.

## Input contract

Start with `--example` for a complete, editable version 1 document. Supply one organization, project, currency and comparable deployment basis per file.

| Document | Maximum UTF-8 size | Contents |
| --- | ---: | --- |
| `--input` | 16 MiB | Independent comparison data, including any inline `ledger.entries` |
| `--ledger` | 32 MiB | Separate `sandbox.ledger.v1` operator capture |
| `costs.json` | 96 MiB | Complete comparison on standard output, including the final newline |

Limits include whitespace and apply equally to files and stdin. Use `-` for at most one input. A version 1 ledger may contain up to 50,000 raw deliveries, counting retries before deduplication. Each window accepts up to 50,000 expected IDs.

Use UTF-8 JSON with unique keys in each object. Whitespace, key order and valid string escapes are flexible. A second `micros` field in the same object fails even if spelled `m\u0069cros`. Use UTC timestamps in `YYYY-MM-DDTHH:mm:ss.sssZ` form and nonnegative safe integers in base units, with the [storage total exception](#exact-storage-quantities) below. Decimal and exponent notation are rejected. Reference IDs contain 1–128 ASCII letters, digits, dots, underscores, colons or hyphens. Provide opaque evidence IDs only. Keep credentials, invoice contents, user data and commands out of the file and report.

- `source` is `synthetic` or `reported`. The latter means a caller supplied records for review. The CLI cannot authenticate those records.
- `basis` fixes region, isolation, retention, advertised slots, recovery targets, active workspace-days, optional revenue and its evidence. Document workload and revenue separately with `workloadRef` and `revenueRef`. Set unavailable references to `null`.
- `workload` permits one row per class, including optional `platformFailure`. Set `count`, `durationMs`, `cleanupMs`, `cpus` and `memoryMB`. In version 1 at most 100,000 attempts and 20 million attempt-slot comparisons are accepted. Each advertised slot must support any class. Never insert a guessed duration into the measurement ledger.
- `deployments` requires `zeroWarm`, `cappedWarm` and `thirdParty`. Give each its own `pricingRef`, `laborRef` and `latencyRef`. Include a dated offer, commitments, discounts, minimums, support costs and independently reviewed labor allocation in the source evidence. Normalize currency and billing boundaries first.
- `capacityMicros` covers the entire paid reservation, including standby. `warmCap` counts continuously reserved warm slots and `warmSlotMicros` is the extra cost per slot over the observation. Exclude amounts already in the reservation. A purely per-use purchase has zero fixed capacity cost.
- `cpuSecondMicros` and `gibSecondMicros` price only incremental execution. Use zero for charges fully covered by the reservation. `coldStartMs`, `warmStartMs` and `queueMs` are fixed scenario inputs. `hourlyMicros` is the allocated labor rate.
- `meters` takes `units` and `micros` for volume, snapshot and replica byte-milliseconds, database and monitoring, inbound and outbound bytes, object requests and identity. Supply operations, support and backup-drill time directly in milliseconds. Split raw measurements before exceeding safe integer limits. Preserve their exact combined quantities across the original observation window.
- `budget` supplies soft and hard limits, existing reserved micros and the next request's CPU, memory and timeout. The projection uses this report's confirmed spend and the selected deployment's rates. Supply outstanding holds, including unknown durations, in `reservedMicros`. A committed balance at the ceiling or an additional reservation above it blocks projected admission. The live scheduler remains responsible for transactional admission, cancellation, reads, protection and export.
- `drill` supplies two domain slot counts, the zero-based lost domain, last usable recovery point, loss time and return time. Use the same time range as the reporting windows.

### Exact storage quantities

One GiB held for an hour contributes 3,865,470,566,400,000 byte-milliseconds. Even one small workspace can exceed the safe JSON integer limit during its third hour. Keep each raw posting, its reversal and all money fields in the existing numeric format. Split larger observations at actual time boundaries before ingestion. Allocate integer charges across the parts using cumulative rounding, preserving the original amount. Do not shorten the billing period to fit the limit.

For both comparison formats, the following rule applies to `units` in the deployment model, per-window and combined totals and usage reports. Only `volume_byte_ms`, `snapshot_byte_ms` and `replica_byte_ms` may exceed 9,007,199,254,740,991. Use a JSON number through that value. Above it use a 16–35 digit decimal string without a leading zero, sign, separators or exponent. For example, one GiB over 72 hours plus one byte-millisecond is `"278313880780800001"`. A signed `ledgerMinusModel[].deltaUnits` uses the same rule by absolute value and a minus sign for a negative difference. A reversal can return a total to the numeric form.

Read quantities with `BigInt(value)` after validation. Keep their exact value and type in evidence files. Rounded GiB-hours are only for display. Update comparison and review tools together before collecting larger reports. Earlier tools may reject a string total. Re-export the original data instead of rounding a rejected value.

### Cost calculation

Each class arrives at deterministic, evenly spaced midpoints with a final allowance for its nominal run and cleanup. The first available slot handles the request after the specified queue floor. Lower-numbered slots win ties and the first `warmCap` slots are warm. Compute covers startup, execution and cleanup with per-attempt CPU and memory rounding. Queue time is measured separately. Failed, timed-out and canceled attempts consume capacity and incremental compute. Only successful jobs cleaned before the end of the half-open observation count in the denominator.

Reserved cost is split in proportion to active versus paid slot-milliseconds across both domains. The remaining capacity is idle. `standbyIncludedMicros` is a subset of idle cost. `failureCostIncludedMicros` is the already included allocated-capacity and compute share for unsuccessful attempts. Never add either field to the total. The disjoint `breakdown` components sum to effective cost. Storage, control plane, warm overhead and labor are fixed for the horizon. Compute, network, object and identity charges scale with load. A zero denominator produces `null`.

Reference utilization is execution plus cleanup divided by published slot time. The sensitivity table scales variable costs, clean successes and hypothetical revenue linearly at a fixed class mix and warm-hit share. It does not rerun a queue at peak. `priceSensitivity` also varies labor and compute independently by 20%. Crossover equals reference utilization times the owned fixed-cost premium divided by the purchased variable-cost premium. Equal slopes, reversed slopes and crossings outside the useful interval have explicit classifications. Recalculate with comparable actual procurement and labor evidence before choosing a deployment.

### Comparing observed execution with modeled overhead

The [scheduler](../packages/control/src/postgres/ledger.ts) uses `execution-v2` for observed process intervals from upgraded workers and new verified corrections. Legacy `allocation-v1` receipts use the scheduler acknowledgment as the execution anchor. Check [the team journal against each allocation](soak-team.md#match-each-task-to-its-usage) before using a capture for a cost comparison. A late acknowledgment can shift legacy usage across a period boundary. Preserve original entries and require independent evidence for any correction. The model uses the same duration and per-attempt rounding. A separate infrastructure posting records each additional charge. Keep original provider evidence, time ranges, resource IDs and allocation rules. A forecast cannot supply missing observations.

| Meter | Units | Charge |
| --- | --- | --- |
| `vcpu_ms`, `mib_ms` | Measured run duration times allocated CPUs or MiB | Run-time CPU and memory at admission rates |
| `run_ms`, `wait_ms`, `cleanup_ms` | Execution, time through start acknowledgment or terminal cancellation, and reported cleanup. These intervals can overlap | Zero on scheduler postings |
| `setup_cleanup_ms` | Setup and cleanup outside the measured execution interval | Incremental CPU and memory for the occupied interval minus its already priced execution |
| `allocated_slot_ms` | Occupied slot time including setup and cleanup | Occupied share of fixed capacity |
| `idle_ms` | Remaining paid slot time | Remaining capacity and separately priced warm capacity |

For a 30-second run with one CPU at 10 micros per second, a 3-second startup and 1-second cleanup, CPU execution costs 300 micros. The full 34 seconds cost 340 micros. The additional 40 micros go to `setup_cleanup_ms`. Subtract after rounding the full and execution amounts independently. Rounding each phase up would overstate short jobs. A capacity-only offer can have zero incremental rates.

Supply externally verified infrastructure entries with `recordUsage`. Compute setup and cleanup from independent observations, excluding time already inside the measured run. Split disjoint activity at reporting boundaries. Reserve costs must partition into occupied and idle shares once. Keep all unconfirmed amounts unresolved. The comparison checks units as well as amounts. Older reports that assigned the occupied share to `run_ms` or extra time to CPU and memory require a fresh comparison from original data. Preserve original ledgers and use explicit corrections for posting errors.

## Ledger and review gates

`ledger.deployment` selects the comparison baseline. Load the full public `Entry` export into `ledger.entries`, including original postings, late adjustments and reversals. Include every linked observation that overlaps the reporting horizon. The two consecutive `windows` cover at most 366 days in total. Supply these independent values and distinct evidence references for each window.

| Value | Evidence | Meaning |
| --- | --- | --- |
| `expectedEntries` | `inventoryRef` | Canonical source IDs, including exclusions and adjustments |
| `infrastructureMicros` | `infrastructureRef` | Fully allocated confirmed cost |
| `expectedRejectedMicros` | `rejectedRef` | Independently reviewed total of active rejected amounts, including an explicit zero when none apply |
| `successes` | `successRef` | Successful runs with confirmed cleanup |

Use a separate reference for every evidence field in both windows. A repeated reference blocks review even when the totals match.

Keep the rejected total separate from the invoice, unit cost and budget spend. Use the original exclusion records for `expectedRejectedMicros`. The report shows observed `rejectedMicros` and `reconciliation.rejectedDifferenceMicros` (observed minus expected). Differences cannot cancel across windows. Older v1 inputs may omit the two rejection fields. Missing or null evidence blocks review even for a zero amount. An absent total produces a null difference. Preserve the old report and regenerate it from independent records before requesting review.

The replay deduplicates by ID and by run, attempt, resource, meter, interval and correction target. Matching retries remain visible in `duplicateDeliveries`. Conflicting amounts, mismatched reversals and invalid correction chains fail the command. A reversal repeats the original interval, units, amount and rule with its own ID, evidence and `reverses` link. A replacement uses `corrects` after reversal. The public window function splits intervals using cumulative integer portions and assigns boundary points to the following window. Late postings retain their original interval.

Unknown charges require `micros=null`. Review requires an exact reversal and a linked replacement for the same resource, run, attempt and meter. A measured interval may differ from the original uncertain interval. The chain must end in an active confirmed observation with units, amount and evidence. A reversal alone, an exclusion or a withdrawn replacement leaves the unknown unresolved for settlement. The report keeps the full canonical public entries in `ledger.sources` for verification.

The synthetic ledger distributes its aggregate meters across equal windows and includes repeated delivery, a cross-window reversal and replacement, a rejected 500-micro charge and an unknown duration. Its two fixed check totals are 48,622,277 and 48,622,280 micros. There are 949 and 951 cleaned successes respectively. Both monetary differences are zero. The second window remains unresolved. This fixture tests arithmetic and replay only.

Review `ledger.windows[].reconciliation`, `duplicateExpectedIds`, `unknown`, `late`, `rejected`, `reversals`, `ledger.sources` and `ledgerMinusModel`. Use the organization, project, deployment, window and source IDs to assign missing receipts to the producer, usage disagreements to the metering owner and invoice or labor differences to the procurement or operations owner. Preserve the input with the report. Obtain corrections from the original source and replay both windows. Never zero out an unknown amount to force agreement.

`gates.readyForReview` only reports completeness and arithmetic checks. Synthetic input, missing evidence, an unresolved window, a mismatch or a failed simulation check blocks it. Even with complete references the CLI always leaves `costsProven`, `platformVerified`, `settled` and `billingAuthorized` false. Obtain independent infrastructure, commercial and settlement review before using amounts externally.

## Compare an operator capture

Obtain [one consistent export](team-operator.md#export-two-usage-windows) over both periods. Build the comparison input from independent records. Set `ledger.entries` to an empty array and add `ledger.origin` containing the expected `deploymentId` and `poolId`. Keep the organization, project, two window boundaries, success counts, references, inventory, rejected totals and invoices in the comparison input. Keep the deployment model selector in `ledger.deployment`.

```sh
node scripts/compare-costs.mjs --input independent.json --ledger readings.json --strict > costs.json
```

A scope or boundary mismatch, unexpected fields or an additional embedded ledger fails the command. The review records the capture time and the observed clean successes in each window. A success count mismatch blocks that window even if both totals add up. An unfinished period or a posting later than the capture time also blocks review. Preserve any difference and investigate it against the original independent records. For the [offline hosting review](hosting-review.md#prepare-the-target-outside-the-pack), independently pin the same deployment and pool under `origin` in the trusted target. File validation cannot establish the provenance of the evidence or the independence of the reviewer.

Long IDs can recur in both windows and the combined source, late and reversal lists. The CLI writes large reports as compact JSON with all sources and lists intact. Smaller reports may be indented. Preserve the exact output bytes for offline review. If a size or delivery limit is exceeded, the CLI exits with code 1 before writing a report. Use the streaming path for a larger capture. Keep review blocked when neither path can represent every linked posting and all required evidence.

## Stream two large windows

Use Node 24.22.2 and the matching control package. Version 1 remains available for small exports. Version 2 keeps the two raw files alongside the report. It uses the built-in SQLite module in a temporary private directory. Reserve scratch space for the indexed postings, aliases, dimensions, inventories, journal and any investigation output. Set `TMPDIR` to a trusted private filesystem with enough free space before starting each command. The index is rebuilt on every invocation. After a crash preserve the original records and check for open writers before retiring leftover scratch files.

1. Select one deployment, organization, project and pool. Capture both adjacent windows in a single [operator transaction](team-operator.md#export-two-usage-windows) using `ledger-stream` and a new file named `ledger.ndjson`. Preserve the operator's counts and SHA-256 independently.
2. Start with the version 1 comparison input, set `version` to `2`, keep `ledger.origin` with the expected deployment and pool IDs, and omit `ledger.entries` and both `expectedEntries` fields. Retain all invoice, rejected amount, success, reference, budget and deployment assumptions. Keep `--input` within 16 MiB.
3. Independently export `inventory.ndjson` in the same directory. The first line contains `format` equal to `sandbox.inventory.v1`, `deploymentId`, `organizationId`, `projectId`, `poolId` and two ordered `windows` with exactly `from`, `to` and `inventoryRef`. For each expected canonical ID in each window write one line with `window` (0 or 1) and `entryId`. Include rejected and reversed entries, reversals and replacements. An observation spanning both windows belongs in each inventory. Alternate deliveries do not count as separate measurements. Keep duplicates for investigation. Finish with a line containing only `expected`, an array with both row counts. The independent inventory must come from the original producer or accounting records. Deriving it from the operator export invalidates the comparison.
4. Freeze both single-link regular files. Serialize each line as compact `JSON.stringify` UTF-8 followed by LF, including the trailer. A line including LF may occupy up to 4,096 bytes. Each file can contain up to 2 GiB. A capture can have up to 2,000,000 deliveries, including aliases. Each window permits 2,000,000 inventory rows. The simulation merges up to seven request classes in time order, with at most 2,000,000 attempts and 20,000,000 attempt-slot comparisons per deployment. These independent limits describe input validation. Measure throughput and disk usage on the review host.
5. Run the comparison. Keep standard output in a new file outside the capture directory. Never use shell redirection to an input file.

```sh
umask 077
node scripts/compare-costs.mjs --input independent-v2.json --streams capture \
  --differences investigation.ndjson --strict > costs.json
```

The optional new investigation file contains `window`, `kind`, `entryId` and `count` per discrepancy. Kinds are `missing`, `unexpected`, `duplicates` and `unknown`. Counts include repeated missing rows. An empty file rules out only these ID discrepancies. Inspect both windows' `reconciliation`, observed and expected success counts, adjustments, rejected amounts, `ledgerMinusModel` and the remaining blockers. Exit 1 means invalid data or a processing failure. Exit 2 with `--strict` preserves a report with unresolved issues. Exit 0 alone grants no permission to invoice anyone.

The ledger stream begins with `sandbox.ledger.v2` scope, read time and two observed windows. Canonical entries precede aliases. The final counts cover both groups. Each group follows posting time order. The report replaces large source arrays with counts, the exact byte and line totals and SHA-256 of both streams. Keep the files with the [offline review](hosting-review.md#streaming-settlement-evidence). The reviewer rebuilds its own index and independently apportions amounts and units. Keep operator receipts, costs and supplier records in protected storage. Confirm that each project, run, billing period and actual infrastructure expense came from the reviewed workload before signing.

## Failure-domain rehearsal boundary

The report simulates arrivals before, during and after one loss. During the fault it caps new placements at the surviving slot count. Existing work is assumed to continue. It checks reserve capacity, 72 hours of coverage, recovery-point age up to five minutes, recovery time up to fifteen minutes, phase coverage, non-fault platform failure rate below 0.1% and cleanup within ten minutes. It exercises each pause and resume against pure admission policy using isolated scenario references. Stage records include request classes, throughput and queue, cold and warm p50/p95/p99 values. Empty samples produce `null`.

A real T46 exercise still requires continuous observed traffic, measured sustainable capacity, actual loss and restoration, stale-node fencing, backup and key recovery, verified rejoin, measured false refusals and cleanup backlog, and recorded operator actions. T47 requires two independent reporting windows with actual source records and costs. Preserve separate sign-offs for security, capacity, recovery and settlement.
