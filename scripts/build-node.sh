#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/build-node.sh amd64|arm64 NEW_OUTPUT_DIRECTORY [--hardware|--storage]'
[[ ($# == 2 || ($# == 3 && ( $3 == --hardware || $3 == --storage ))) && ( $1 == amd64 || $1 == arm64 ) ]] || fail "$usage"
require_source
mkdir -m 700 -- "$2" || fail "Choose an unused destination."
out=$(cd "$2" && pwd -P)
export GOARCH=$1 GOOS=linux
build=(go -C "$root" build -trimpath -mod=readonly -buildvcs=false)
if [[ ${3:-} == --hardware ]]; then
    "${build[@]}" -tags sandbox_hardware -o "$out/sandbox-node" ./cmd/sandbox-node
    "${build[@]}" -o "$out/sandbox-guest" ./internal/hardware/cmd/sandbox-guest
elif [[ ${3:-} == --storage ]]; then
    "${build[@]}" -tags sandbox_storage -o "$out/sandbox-node" ./cmd/sandbox-node
    "${build[@]}" -o "$out/sandbox-store" ./cmd/sandbox-store
else
    "${build[@]}" -o "$out/sandbox-node" ./cmd/sandbox-node
fi
