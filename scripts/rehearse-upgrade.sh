#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Exercise a cutover and a rollback on private data. Never use the live data directory.
source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/rehearse-upgrade.sh PREVIOUS_BIN [CANDIDATE_BIN | --install]'
if [[ $# == 1 && $1 == --help ]]; then echo "$usage"; exit; fi
[[ $# == 1 || $# == 2 ]] || fail "$usage"
previous=$(cd -- "$1" && pwd -P)
candidate="$root/bin"
if [[ ${2:-} != --install && $# == 2 ]]; then candidate=$2; fi
candidate=$(cd -- "$candidate" && pwd -P)
[[ $previous != "$candidate" ]] || fail 'Use separately verified previous and candidate bundles.'
check_bundle() {
    [[ -x $1/sandbox && -x $1/sandboxd && -s $1/SHA256SUMS ]] ||
        fail 'Use the bin directory of an authenticated release.'
    (cd -- "$1" && sha256sum -c SHA256SUMS)
}
check_bundle "$previous"
check_bundle "$candidate"
private_run
work=$(cd -- "$work" && pwd -P)
# Preserve the Docker context only for the opt-in Linux installer test.
if [[ ${2:-} == --install ]]; then export DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}"; fi
export HOME="$work/home"
bin="$HOME/.local/lib/ramulus-sandbox"
cli="$bin/sandbox"
data="$work/state"
stage() {
    mkdir -p -- "$bin"
    cp "$1/sandbox" "$1/sandboxd" "$bin/"
}
verify_pair() {
    for name in sandbox sandboxd; do cmp "$1/$name" "$bin/$name"; done
}
check_state() {
    local label=$1
    "$cli" --json operation by-key save-original >/dev/null
    "$cli" --json file get "$volume" draft --out "$work/$label" >/dev/null
    cmp "$work/original" "$work/$label"
    if "$cli" --token-file "$work/device" volume get "$volume" >/dev/null 2>"$work/denial"; then
        fail 'Revoked device was accepted.'
    fi
    grep -q 'HTTP 401' "$work/denial" || fail 'Expected an authentication rejection.'
}

stage "$previous"
verify_pair "$previous"
start_server "$data"
printf 'Saved before upgrade\000\377\n' >"$work/original"
volume=$("$cli" --json volume create upgrade --key create-upgrade | sed -nE 's/.*"id":"(vol_[0-9a-f]{32})".*/\1/p')
[[ -n $volume ]] || fail 'Missing volume.'
"$cli" --json file put "$volume" draft "$work/original" --key save-original >/dev/null
device=$("$cli" --json credential create temporary --volume "$volume" --out "$work/device" |
    sed -nE 's/.*"id":"(dev_[0-9a-f]{32})".*/\1/p')
[[ -n $device ]] || fail 'Missing device.'
"$cli" --token-file "$work/device" volume get "$volume" >/dev/null
"$cli" --json credential revoke "$device" >/dev/null
check_state before
stop_server

cp -pR "$data" "$work/offline"
mv "$bin" "$work/previous"
if [[ ${2:-} == --install ]]; then
    "$root/scripts/install.sh" --prebuilt
else
    stage "$candidate"
fi
verify_pair "$candidate"
start_server "$data"
check_state after
printf 'Candidate-only edit\n' >"$work/changed"
"$cli" --json file put "$volume" draft "$work/changed" --key candidate-edit >/dev/null
"$cli" --json file get "$volume" draft --out "$work/readback" >/dev/null
cmp "$work/changed" "$work/readback"
stop_server

# Simulate a failed cutover after writes. Keep both generations separate.
mv "$bin" "$work/failed-bin"
mv "$data" "$work/failed-state"
mv "$work/previous" "$bin"
mv "$work/offline" "$data"
verify_pair "$previous"
start_server "$data"
check_state rollback
stop_server
check_bundle "$previous"
check_bundle "$candidate"
printf 'Upgrade and rollback preserved binary identity, original file, receipt and revocation.\n'
