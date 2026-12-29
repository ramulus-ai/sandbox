#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/verify.sh [--linux]'
if [[ $# == 1 && $1 == --help ]]; then echo "$usage"; exit; fi
[[ $# == 0 || ( $# == 1 && $1 == --linux ) ]] || fail "$usage"
if [[ ${1:-} == --linux ]]; then require_linux_user; fi
require_source
cd "$root"
private_run
work=$(cd -- "$work" && pwd -P)
for script in scripts/*.sh; do bash -n "$script"; done
go version
unformatted=$(gofmt -l ./*.go cmd conformance examples internal sdk)
[[ -z $unformatted ]] || fail "Run gofmt on these files first: $unformatted"
go vet -mod=readonly ./...
go test -mod=readonly -count=1 -timeout=3m ./...
"$root/scripts/build.sh" "$work/bin"
"$root/scripts/rehearse.sh" "$work/bin"

if [[ ${1:-} == --linux ]]; then
    "$work/bin/sandboxd" -check -image alpine:3.22
    SANDBOXD_TEST_BIN="$work/bin/sandboxd" go test -mod=readonly -v -count=1 -timeout=3m ./conformance
else
    printf 'Live Linux Docker conformance skipped. Use scripts/verify.sh --linux on a dedicated machine.\n'
fi
