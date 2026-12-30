#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Restore the first of two live checkpoints made by one private loopback server.
source "$(dirname -- "$0")/lib.sh" || exit 1
[[ $# -le 1 ]] || fail 'Usage: scripts/rehearse-live-checkpoint.sh [BINARY_DIRECTORY]'
bin=${1:-"$root/bin"}
cli="$bin/sandbox"
[[ -x $cli && -x "$bin/sandboxd" ]] || fail 'Run scripts/build.sh first.'
# Older macOS installations may provide the readiness timeout under this name.
if ! command -v timeout >/dev/null; then
    command -v gtimeout >/dev/null || fail 'The readiness probe needs timeout or gtimeout.'
    timeout() { gtimeout "$@"; }
fi

checkpoint() {
    local lines deadline report
    lines=$(wc -l <"$work/server.log")
    jobs -pr >"$work/running"
    [[ $server_pid == "$original_pid" ]] && grep -Fxq "$server_pid" "$work/running" ||
        fail 'The original server is no longer a running child.'
    kill -USR1 "$server_pid" || fail 'Could not request a live checkpoint.'
    deadline=$((SECONDS + 30))
    while (( SECONDS < deadline )); do
        kill -0 "$server_pid" 2>/dev/null || fail 'Server exited during checkpoint.'
        grep -q 'Checkpoint failed' "$work/server.log" && fail 'Server reported a checkpoint failure.'
        # Only accept a complete generation and digest from the same new log line.
        report=$(tail -n "+$((lines + 1))" "$work/server.log" |
            sed -nE 's/^.*Checkpoint complete \{"generation":"(checkpoint-[0-9a-f]{32})",[^{}]*"catalogSha256":"([0-9a-f]{64})"[^{}]*\}$/\1 \2/p')
        if [[ -n $report ]]; then
            read -r generation digest <<<"$report"
            [[ -d "$work/backup/$generation" ]] || fail 'Missing checkpoint directory.'
            return
        fi
        sleep 0.1
    done
    fail 'No valid checkpoint completion within 30 seconds.'
}

expect_http() {
    local status=$1
    shift
    if "$cli" "$@" >/dev/null 2>"$work/error"; then
        fail "Request succeeded despite expected HTTP $status."
    fi
    grep -q "HTTP $status " "$work/error" || fail "Expected HTTP $status."
}

private_run
work=$(cd -- "$work" && pwd -P)
mkdir "$work/backup"
printf 'Before\000\377\n' >"$work/before"
printf 'After\000\376\n' >"$work/after"
start_server "$work/original" -backup-dir "$work/backup" -checkpoint-on-signal
original_pid=$server_pid
volume=$("$cli" --json volume create sample --key create-sample | sed -nE 's/.*"id":"(vol_[0-9a-f]{32})".*/\1/p')
[[ -n $volume ]] || fail 'Missing workspace.'
"$cli" --json credential create device --volume "$volume" --out "$work/device" --key issue-device >/dev/null

for phase in before after; do
    "$cli" --json file put "$volume" draft "$work/$phase" --key "upload-$phase" >/dev/null
    "$cli" --json operation by-key "upload-$phase" >"$work/$phase-receipt"
    grep -q '"state":"succeeded"' "$work/$phase-receipt" || fail 'Missing successful upload receipt.'
    "$cli" --token-file "$work/device" file get "$volume" draft --out "$work/$phase-read" >/dev/null
    cmp -s "$work/$phase" "$work/$phase-read" || fail 'Live bytes differ.'
    checkpoint
    "$cli" --json usage | grep -q '"lastCheckpointPoint":' || fail 'No verified service recovery point reported.'
    if [[ $phase == before ]]; then
        first=$generation
        expected=$digest
    fi
done
[[ $generation != "$first" && $digest != "$expected" ]] || fail 'Checkpoint generation or catalog reused.'
stop_server

cp "$work/original/recovery.key" "$work/key"
"$bin/sandboxd" -data "$work/service" -key-file "$work/key" \
    -restore-state "$work/backup/$first" -expect-sha256 "$expected" >"$work/restored"
grep -Fq "\"catalogSha256\":\"$expected\"" "$work/restored" || fail 'Wrong catalog restored.'
start_server "$work/service" -key-file "$work/key"
"$cli" --json file get "$volume" draft --out "$work/recovered" >/dev/null
cmp -s "$work/before" "$work/recovered" || fail 'First checkpoint bytes changed.'
"$cli" --json operation by-key upload-before >"$work/receipt"
cmp -s "$work/before-receipt" "$work/receipt" || fail 'Original receipt changed.'
expect_http 404 operation by-key upload-after
for stale in "$work/device" "$work/original/admin.token"; do
    expect_http 401 --token-file "$stale" volume list
done
stop_server
printf 'Live checkpoints passed. The first draft and receipt survived. The later write was absent and old credentials failed.\n'
