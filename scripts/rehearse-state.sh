#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Exercise the daemon's public offline tooling on private synthetic data only.
source "$(dirname -- "$0")/lib.sh" || exit 1
[[ $# -le 1 ]] || fail 'Usage: scripts/rehearse-state.sh [BINARY_DIRECTORY]'
bin=${1:-"$root/bin"}
[[ -x "$bin/sandbox" && -x "$bin/sandboxd" ]] || fail 'Run scripts/build.sh first.'
private_run
work=$(cd -- "$work" && pwd -P)
cli="$bin/sandbox"
daemon="$bin/sandboxd"
printf 'Offline draft\000\377\n' >"$work/sample"
start_server "$work/original"
volume=$("$cli" --json volume create sample --key create-sample | sed -nE 's/.*"id":"(vol_[0-9a-f]{32})".*/\1/p')
[[ -n $volume ]] || fail 'Missing workspace.'
"$cli" --json file put "$volume" draft "$work/sample" --key upload-sample >/dev/null
"$cli" --json snapshot create "$volume" >/dev/null
"$cli" --json credential create device --volume "$volume" --out "$work/device" >/dev/null
"$cli" --token-file "$work/device" volume get "$volume" >/dev/null
if "$daemon" -data "$work/original" -checkpoint "$work/live" >/dev/null 2>&1; then
    fail 'Accepted a checkpoint while the server held the writer lock.'
fi
stop_server

cp "$work/original/recovery.key" "$work/key"
"$daemon" -data "$work/original" -checkpoint "$work/generation" >"$work/report"
digest=$(sed -nE 's/.*"catalogSha256":"([0-9a-f]{64})".*/\1/p' "$work/report")
[[ -n $digest ]] || fail 'Missing generation digest.'
for flag in restore-volume restore-state checkpoint expect-sha256; do
    args=(-data "$work/empty" -key-file "$work/key")
    if [[ $flag == restore-volume || $flag == expect-sha256 ]]; then
        args+=(-restore-state "$work/generation")
    fi
    if [[ $flag == restore-volume ]]; then args+=(-expect-sha256 "$digest"); fi
    if timeout 5 "$daemon" "${args[@]}" "-$flag" "" >"$work/result" 2>"$work/error"; then
        fail "Empty -$flag unexpectedly succeeded."
    fi
    grep -q -- "-$flag requires a non-empty value" "$work/error" || fail "Wrong failure for empty -$flag."
    [[ ! -e $work/empty ]] || fail "Empty -$flag created state."
done
for mode in service volume; do
    args=(-data "$work/$mode" -key-file "$work/key" -restore-state "$work/generation" -expect-sha256 "$digest")
    if [[ $mode == volume ]]; then args+=(-restore-volume "$volume"); fi
    "$daemon" "${args[@]}" >"$work/$mode-report"
    start_server "$work/$mode" -key-file "$work/key"
    restored=$("$cli" --json volume list | sed -nE 's/.*"id":"(vol_[0-9a-f]{32})".*/\1/p')
    [[ -n $restored ]] || fail 'Missing replacement volume.'
    "$cli" --json file get "$restored" draft --out "$work/$mode-draft" >/dev/null
    cmp "$work/sample" "$work/$mode-draft"
    if [[ $mode == service ]]; then
        [[ $restored == "$volume" ]] || fail 'Original workspace identity lost.'
        "$cli" --json operation by-key upload-sample >/dev/null
        "$daemon" -data "$work/service" -diagnostics | grep -q '"hotReceipts":' || fail 'Diagnostics missing.'
    else
        [[ $restored != "$volume" ]] || fail 'Single-volume restore reused original ID.'
    fi
    for stale in "$work/device" "$work/original/admin.token"; do
        if "$cli" --token-file "$stale" volume list >/dev/null 2>"$work/denied"; then
            fail 'Replacement accepted an old credential.'
        fi
        grep -q 'HTTP 401' "$work/denied" || fail 'Expected an authentication rejection.'
    done
    stop_server
done
printf 'Synthetic recovery passed. Both restores matched, service receipts survived and old credentials were rejected.\n'
