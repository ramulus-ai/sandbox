<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Standalone daemon capacity

This profile covers an idle service and a single writer building receipt history. Use [the deployment guide](README.md) for production checks, admission limits and the restore procedure.

## What was measured

On 2026-12-29 we used two Ubuntu 26.04.1 LTS ARM64 guests on one Apple M4 host running macOS 27.3. Each guest used Linux 7.0.0-48-generic, 2 vCPUs, 1.5 GiB RAM, no swap, and ext4 on a 12 GiB virtual disk. The disks shared an SSD. Idle and history runs overlapped on separate guests. Within each comparison both builds used the same guest. Scheduling, page cache and storage contention can affect these numbers. Repeat on the target hardware before sizing a service, especially on the 4 vCPU, 8 GiB reference configuration with a dedicated SSD.

The clean baseline was commit `cf1ba3ff359390ea7fb536d161a3027a6acfb2c1`. The candidate was a single working-tree copy at 07:06:39 UTC on that base, including untracked files, Go web code and compiled UI assets. Later edits, this report and the measurement script are outside the sample. The manifest digests below cover SHA-256 lines for regular files in bytewise path order with a leading `./`. They identify file contents and paths, excluding mode bits.

| Input | SHA-256 |
| --- | --- |
| Baseline manifest, 89 files | `dbf20a96aae0c4bbefbeebf5a5dbd62ef80f629201d693c47ae731002027ac57` |
| Candidate manifest, 483 files | `1c2f1e44e0fd69b0502198d3c9b217dc75cf09acd6cc13349f0cde8460e88891` |
| Baseline ARM64 daemon | `836d98825e3bc6799f0d5bbfc3903db968bd260d8e53d8cfbf73b6a02aff23ed` |
| Candidate ARM64 daemon | `c78e23a07655116d054647deb59caf09843b2892a80349a2168749b7dcec3aaf` |

Go 1.27.4 built both versions with `CGO_ENABLED=0`, `-mod=readonly -trimpath -buildvcs=false`. The daemon binaries inside the `scripts/bundle.sh` archives matched the standalone builds byte for byte. Bundles include both programs, checksums and corresponding source. Container images are separate. Only ARM64 ran in a guest.

| Linux build | Daemon bytes | CLI bytes | Bundle bytes (.tar.gz) |
| --- | ---: | ---: | ---: |
| ARM64 baseline | 11,786,249 | 9,821,552 | 11,877,142 |
| ARM64 candidate | 16,970,531 | 9,821,552 | 15,062,436 |
| AMD64 baseline | 12,724,408 | 10,627,916 | 13,021,817 |
| AMD64 candidate | 18,024,208 | 10,627,916 | 16,264,055 |

## Idle service

Run as a non-root Linux user with a private temporary directory, Bash, curl, awk, standard Linux utilities and permission to read `/proc/PID/smaps_rollup`. Choose two trusted binaries and a **new** output directory.

```sh
GOMAXPROCS=2 ./scripts/measure-idle.sh "$baseline" "$candidate" "$out"
```

The script starts the two daemons together on separate ephemeral loopback ports with fresh private state and default storage settings. Each receives a health check before settling. No HTTP requests run during sampling. `run.txt` identifies the binaries, kernel, tick frequency and UTC window. `samples.csv` pairs RSS in KiB with cumulative process ticks. `summary.txt` reports the arithmetic mean, sampled peaks and CPU usage. The CPU percentage is 100 times the change in user plus system ticks divided by clock ticks per second and elapsed uptime in seconds. The script stops its children and removes their temporary state. For a smoke test only, append `0 5` to use a zero-second settle and five-second observation.

The measured run settled for 300 seconds, then sampled both daemons 121 times over 605.51 seconds, roughly every five seconds. CPU accounting used 100 ticks per second. One tick changes the reported mean by about 0.00165 percentage points.

| Daemon | Mean RSS, KiB | Peak RSS, KiB | CPU ticks used | Mean CPU, % of one core |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 8,188 | 8,188 | 3 | 0.004955 |
| Candidate | 9,120 | 9,120 | 3 | 0.004955 |

The mean and maximum paired RSS increases were both 932 KiB, below the 16 MiB allowance. Mean candidate CPU stayed below 1% of one core. The small tick counts limit precision. These numbers cover only the daemon process. Separately, a single guest process snapshot after the run showed 94,572 KiB RSS for dockerd and 63,608 KiB for containerd. Shared pages can overlap. Budget separately for the engine, running jobs, client and filesystem cache.

## Restart and receipt lookup

All runs used separate private state on the same guest with `GOMAXPROCS=2`. We ran the baseline, then the candidate, then repeated the baseline. Each run started 30 fresh daemon processes with empty state and timed through a successful `GET /healthz`. We kept the last process, created one volume, then sent 9,999 sequential stop requests for that volume. Each request had its own idempotency key. All 10,000 operations used the real HTTP mutation and durable commit paths.

We stopped the service cleanly and timed 30 new processes opening the same data, each through a verified archived `GET /v1/operations/by-key/{key}`. After the first restart we alternated 100 distinct archived and 100 distinct recent keys over loopback HTTP with connection reuse. We checked that each response contained the original operation ID and `state=succeeded`. Times include client decoding. Process startup includes reading the local credential. The OS cache stayed enabled, so these are fresh processes with potentially warm files. No browser, TLS, WAN, running jobs, production mounts or background backup workload were involved.

| Sample | Runs | p50, ms | p95, ms | Worst, ms |
| --- | ---: | ---: | ---: | ---: |
| Baseline empty start | 30 | 46.273 | 153.368 | 161.772 |
| Candidate empty start | 30 | 20.056 | 36.141 | 40.051 |
| Baseline repeat empty start | 30 | 94.256 | 382.450 | 428.995 |
| Baseline restart to verified lookup | 30 | 71.957 | 237.027 | 332.745 |
| Candidate restart to verified lookup | 30 | 36.965 | 57.060 | 59.400 |
| Baseline repeat restart to verified lookup | 30 | 18.590 | 34.774 | 36.223 |
| Baseline recent key | 100 | 0.563 | 1.913 | 5.327 |
| Candidate recent key | 100 | 0.347 | 0.635 | 1.073 |
| Baseline repeat recent key | 100 | 0.134 | 0.275 | 0.515 |
| Baseline archived key | 100 | 0.747 | 2.468 | 7.343 |
| Candidate archived key | 100 | 0.451 | 0.870 | 1.673 |
| Baseline repeat archived key | 100 | 0.178 | 0.382 | 0.662 |

Percentiles use the nearest rank. All measured restarts finished within five seconds. Both key groups met the 200 ms p95 budget on all three completed workloads.

The first candidate run completed 30 empty starts (p50 226.129 ms, p95 511.860 ms, worst 542.287 ms), then a stop request failed in the HTTP client before 1,000 writes. The client had an eight-second deadline. The cause remains unknown. The table shows a fresh candidate run and a baseline repeat with a 45-second client deadline. The repeat's 200-second overall limit expired during a second upgrade copy, after all baseline measurements finished. Changing host load and different run windows preclude attributing latency differences to code alone.

In a separate upgrade check, the candidate opened an offline copy of the baseline's 10,000-record history and verified an archived key in 565.808 ms from process launch. All 100 recent and 100 archived IDs matched. Their p95s were 0.854 ms and 2.182 ms respectively. This check covers ordinary storage and the sampled operation types.

### History growth

Each completed write run ended with 464 hot receipts and 9,536 archived receipts in 19,072 files. Before writes and after every 1,000 operations we summed regular-file lengths for logical size and counted allocated blocks across the private state tree, including directories. Disk peaks are the highest observed values during writes. Short-lived staging, journal traffic and the underlying virtual disk can require more space. RSS is the daemon's Linux `VmHWM`, excluding the load generator and engine.

| Write run | Logical growth, B | Allocated growth, B | Peak sampled allocation, B | Peak sampled state file, B | Daemon peak RSS, KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline | 11,735,557 | 80,084,992 | 80,125,952 | 327,547 | 16,184 |
| Candidate | 12,028,795 | 80,117,760 | 80,158,720 | 335,452 | 17,924 |
| Baseline repeat | 11,735,609 | 80,064,512 | 80,105,472 | 327,518 | 16,748 |

### Storage decision

Retain JSON state and the dual archive indexes for this measured workload. Reassess storage before expanding the workload, on a restart above five seconds, or when either receipt lookup p95 exceeds 200 ms. Successful lookups alone do not bound archive growth. Each keyed cold receipt uses two files. Job results and other metadata also consume inodes. Full checkpoints use the [versioned catalog](README.md#whole-service-checkpoints-and-independent-recovery). Beyond 99,996 history files, staging uses a length-prefixed stream with one copy per receipt. The storage cost of both indexes returns on full recovery.

Use `sandboxd -diagnostics -data "$data"` to track hot receipts, cold receipts, cold keys, results and logical sizes. Also monitor free inodes, allocated blocks, space for atomic state replacement and checkpoint staging. Allow for the growth expected before the next verified checkpoint. If the generation would no longer fit, stop increasing load and rehearse a migration that preserves idempotency and lookup by both ID and key. Never prune receipt files to make a backup fit.

For a repeatable storage check, run the existing fixture with a private `TMPDIR` on the filesystem under test.

```sh
SANDBOX_HISTORY_PROFILE=1 GOMAXPROCS=2 go test -count=1 -timeout=10m -v \
    -run '^TestHistoryProfile$' ./internal/server
```

This fixture writes 10,000 synthetic receipts through the archive writer, reopens the server in process and exercises the HTTP handler for 100 keys in each group. It skips individual network mutations and process launches. For a process comparison, repeat the live workload above, recording raw timings, failures and disk allocation for each revision.

### Large history recovery profile

On Linux, use a private temporary directory with room for at least 300,000 free inodes and 1.4 GiB free space for the synthetic profile. Supply a matching daemon. Set `SANDBOX_HISTORY_LEGACY` to an independently retained v1-only daemon to additionally verify refusal before state publication. Without either binary the fixture exercises the Go recovery functions in process.

```sh
SANDBOX_LARGE_HISTORY=1 SANDBOX_HISTORY_DAEMON="$bin/sandboxd" \
    go test -count=1 -timeout=10m -v -run '^TestLargeHistoryRecovery$' ./internal/server
```

In an ARM64 Linux VM with two Go scheduler threads and private tmpfs, 50,001 cold receipts, 50,001 key indexes and one result occupied 61,502,004 logical bytes. The v1-only build failed to checkpoint the fixture at the archive entry limit. A v2 development build wrote a 30,966,633-byte encrypted catalog. After removal of the synthetic source, the test compared all 100,002 receipt files byte for byte, checked the job and its output and looked up and replayed 100 operations through the HTTP handler. The test engine executed once. The single-volume path recovered a fresh volume with no history. An older daemon refused the new generation.

The fixture synthesizes history from real handler responses without a live mutation for every index. Memory-backed storage, a fake job engine and in-process handler timings say little about disk flushes, service throughput or recovery from physical host loss. Retest on the deployment filesystem.

## Recovery evidence and limits

A separate Ubuntu ARM64 drill used earlier resilience builds, three VMs on the same physical host and synthetic data. The writer and replacement used dedicated 64 MiB ext4 slots with hard byte and inode limits. A third guest served NFSv4.2 over a loopback SSH tunnel. The writer was stopped before recovery on the replacement.

| Operation | Command time | Observed scope |
| --- | ---: | --- |
| Drained encrypted checkpoint | 440 ms | One volume, four snapshots, two job results and 12 hot receipts. No archived receipts. |
| Full restore | 127 ms | Preserved workspace identity, history, results and snapshots. |
| Single-volume restore | 74 ms | Fresh workspace ID without old history, results or snapshots. Measured after correcting creation of empty history directories. |

Both restores reproduced the test files. Old administrator and device credentials returned HTTP 401, and both replacements wrote a new snapshot. Command times exclude detection, provisioning, key retrieval, authorization, verification and cutover. Automatic volume snapshots leave the whole-service recovery point unchanged.

Physical storage failure, sustained capacity and production recovery objectives remain unverified. Measure recovery on independent hardware with representative data and busy writers. Include the entire outage through a verified new job, and measure data loss against the last consistent whole-service point. A production review still needs repeated loss drills and sustained load testing.
