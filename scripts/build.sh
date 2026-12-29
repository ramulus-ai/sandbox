#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
require_source
[[ $# -le 1 ]] || fail 'Usage: scripts/build.sh [OUTPUT_DIRECTORY]'
out=${1:-"$root/bin"}
mkdir -p -- "$out"
out=$(cd -- "$out" && pwd -P)
go -C "$root" build -mod=readonly -trimpath -buildvcs=false -o "$out/" ./cmd/sandbox ./cmd/sandboxd
