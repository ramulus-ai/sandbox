#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/bundle-node.sh amd64|arm64 NEW_OUTPUT_FILE.tar.gz'
[[ $# == 2 && ( $1 == amd64 || $1 == arm64 ) && $2 == *.tar.gz ]] || fail "$usage"
source "$root/scripts/pack-release.sh"
prepare_release "$2"

# Keep the original source stream and build both variants from that snapshot.
tree="$work/sandbox"
go -C "$root" run -mod=readonly -buildvcs=false ./cmd/sandboxd -source >"$work/source.tar.gz"
tar -xzf "$work/source.tar.gz" -C "$work"
"$tree/scripts/build-node.sh" "$1" "$work/dedicated"
"$tree/scripts/build-node.sh" "$1" "$work/storage" --storage

pack_release node
