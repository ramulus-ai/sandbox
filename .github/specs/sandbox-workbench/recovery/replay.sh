#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Compare recorded markers against the checkout's offline review rules.
set -euo pipefail
umask 077
unset CDPATH
dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
root=$(cd "$dir/../../../.." && pwd -P)
export GOPROXY=off GOENV=off GOWORK=off GOTOOLCHAIN=local GOFLAGS= CGO_ENABLED=0
export SANDBOX_TRACE_ROOT="$dir/measurements"
work=$(mktemp -d "${TMPDIR:-/tmp}/sandbox-traces.XXXXXXXX")
trap 'rm -r -- "$work"' EXIT
mkdir -p "$work/internal/evidence"
cp "$root/go.mod" "$work/"
cp "$root"/internal/evidence/*.go "$dir/recorded_test.go" "$work/internal/evidence/"
go -C "$work" test -mod=readonly -count=1 -v -run '^TestRecordedRecoveryCadence$' ./internal/evidence
