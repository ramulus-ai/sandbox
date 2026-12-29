#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/bundle.sh amd64|arm64 NEW_OUTPUT_FILE.tar.gz'
[[ $# == 2 && ( $1 == arm64 || $1 == amd64 ) ]] || fail "$usage"
require_source
out=$2
[[ ! -e "$out" && ! -L "$out" ]] || fail 'Choose a new bundle name.'
private_run "$(dirname -- "$out")"
# Package the same source whitelist as the daemon. Never copy the checkout,
# which may also contain a working installation or untracked user data.
go -C "$root" run -mod=readonly -buildvcs=false ./cmd/sandboxd -source | tar -xzf - -C "$work"
tree="$work/sandbox"
GOOS=linux GOARCH="$1" "$tree/scripts/build.sh" "$tree/bin"
(
    cd "$tree/bin"
    if command -v sha256sum >/dev/null; then
        sha256sum sandbox sandboxd >SHA256SUMS
    else
        shasum -a 256 sandbox sandboxd >SHA256SUMS
    fi
)
# Strip host account names, ACLs and extended attributes from both platforms.
if [[ $(uname -s) == Darwin ]]; then
    flags=(--format ustar --uid 0 --gid 0 --uname root --gname root --no-mac-metadata --no-xattrs --no-acls)
else
    flags=(--format=ustar --numeric-owner --owner=0 --group=0 --mtime=@0 --sort=name)
fi
chmod -R u=rwX,go=rX "$tree"
tar -C "$work" "${flags[@]}" -czf "$work/bundle" sandbox
ln "$work/bundle" "$out"
printf 'Created %s\n' "$out"
