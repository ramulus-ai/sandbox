#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Measure two idle Linux daemons with fresh private state on the same host.
# Only /proc is sampled during the window. No Docker jobs or browser traffic.
set -euo pipefail
umask 077
export LC_ALL=C
unset CDPATH SANDBOX_URL SANDBOX_TOKEN SANDBOX_TOKEN_FILE

fail() {
    printf 'Idle measurement failed: %s\n' "$*" >&2
    exit 1
}

[[ $# == 3 || $# == 5 ]] || fail 'Usage: measure-idle.sh BASELINE CANDIDATE NEW_OUTPUT_DIR [SETTLE_SECONDS OBSERVE_SECONDS]'
[[ $(uname -s) == Linux && $EUID != 0 ]] || fail 'Run as a non-root Linux user.'
[[ -f $1 && -x $1 && -f $2 && -x $2 ]] || fail 'Supply two executable daemon paths.'
settle=${4:-300}
observe=${5:-600}
[[ $settle =~ ^(0|[1-9][0-9]{0,3})$ && $observe =~ ^[1-9][0-9]{0,3}$ ]] || fail 'Use whole seconds below 10000.'
(( observe % 5 == 0 )) || fail 'Observation time must be a multiple of five seconds.'
for tool in awk curl getconf mktemp sha256sum sleep; do
    command -v "$tool" >/dev/null || fail "Missing $tool"
done
hz=$(getconf CLK_TCK)
[[ $hz =~ ^[1-9][0-9]*$ ]] || fail 'Cannot determine CPU tick frequency.'
mkdir -- "$3" || fail 'Use a new output directory.'
out=$(cd -- "$3" && pwd -P)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/sandbox-idle.XXXXXXXX")
pids=()
cleanup() {
    local rc=$? pid
    trap - EXIT
    trap '' INT TERM HUP
    for pid in "${pids[@]}"; do
        kill -TERM "$pid" 2>/dev/null || rc=1
    done
    for pid in "${pids[@]}"; do
        wait "$pid" || rc=1
    done
    rm -rf -- "$scratch" || rc=1
    exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

launch() {
    local name=$1 binary=$2 pid line url= deadline=$((SECONDS + 20))
    local log="$scratch/$name.log"
    [[ $binary == */* ]] || binary="./$binary"
    : > "$log"
    "$binary" -data "$scratch/$name" -listen 127.0.0.1:0 2>"$log" &
    pid=$!
    pids+=("$pid")
    while (( SECONDS < deadline )); do
        kill -0 "$pid" 2>/dev/null || fail "$name exited during startup"
        while IFS= read -r line; do
            if [[ $line =~ Open[[:space:]](http://127\.0\.0\.1:[0-9]+)([[:space:]]|$) ]]; then
                url=${BASH_REMATCH[1]}
                break
            fi
        done < "$log"
        if [[ -n $url ]] && curl -q -fs --noproxy '*' --max-time 1 "$url/healthz" >/dev/null; then
            return
        fi
        sleep 0.05
    done
    fail "$name did not become healthy on loopback"
}

# stat fields 14 and 15 are process user and system ticks, excluding children.
# Strip the parenthesized command first, including any spaces or parentheses.
sample() {
    local pid=$1 row rss
    local -a fields
    row=$(<"/proc/$pid/stat")
    read -ra fields <<< "${row##*) }"
    [[ ${fields[0]} != Z ]] || fail 'Daemon exited during the measurement.'
    rss=$(awk '$1 == "Rss:" && $3 == "kB" {print $2}' "/proc/$pid/smaps_rollup")
    [[ $rss =~ ^[1-9][0-9]*$ ]] || fail 'Cannot read resident memory in KiB.'
    printf '%s,%s' "$rss" "$((fields[11] + fields[12]))"
}

{
    printf 'kernel=%s arch=%s clock_ticks_per_second=%s\n' "$(uname -r)" "$(uname -m)" "$hz"
    printf 'settle_seconds=%s observe_seconds=%s interval_seconds=5\n' "$settle" "$observe"
    printf 'baseline_sha256=%s\n' "$(sha256sum < "$1" | awk '{print $1}')"
    printf 'candidate_sha256=%s\n' "$(sha256sum < "$2" | awk '{print $1}')"
} > "$out/run.txt"
launch baseline "$1"
launch candidate "$2"
date -u '+healthy=%FT%TZ' >> "$out/run.txt"
sleep "$settle"
date -u '+observe_start=%FT%TZ' >> "$out/run.txt"
csv="$out/samples.csv"
printf 'uptime_s,baseline_rss_kib,baseline_ticks,candidate_rss_kib,candidate_ticks\n' > "$csv"
for ((i=0; i<=observe/5; i++)); do
    if (( i > 0 )); then sleep 5; fi
    read -r uptime _ < /proc/uptime
    baseline=$(sample "${pids[0]}")
    candidate=$(sample "${pids[1]}")
    printf '%s,%s,%s\n' "$uptime" "$baseline" "$candidate" >> "$csv"
done
date -u '+observe_end=%FT%TZ' >> "$out/run.txt"
awk -F, -v hz="$hz" '
    NR == 1 { next }
    NR == 2 { start=$1; b0=$3; c0=$5; peak=$4-$2 }
    {
        n++; b+=$2; c+=$4
        if ($2 > bp) bp=$2
        if ($4 > cp) cp=$4
        if ($4-$2 > peak) peak=$4-$2
    }
    END {
        elapsed=$1-start
        if (elapsed <= 0 || $3 < b0 || $5 < c0) exit 1
        printf "samples=%d elapsed_seconds=%.2f\n", n, elapsed
        printf "baseline_mean_kib=%.2f baseline_peak_kib=%d baseline_cpu_pct_one_core=%.6f\n", b/n, bp, 100*($3-b0)/hz/elapsed
        printf "candidate_mean_kib=%.2f candidate_peak_kib=%d candidate_cpu_pct_one_core=%.6f\n", c/n, cp, 100*($5-c0)/hz/elapsed
        printf "mean_delta_kib=%.2f max_paired_delta_kib=%d\n", (c-b)/n, peak
    }
' "$csv" > "$out/summary.txt"
cat "$out/summary.txt"
