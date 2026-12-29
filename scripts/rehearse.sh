#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
[[ $# -le 1 ]] || fail 'Usage: scripts/rehearse.sh [BINARY_DIRECTORY]'
bin=${1:-"$root/bin"}
[[ -x "$bin/sandbox" && -x "$bin/sandboxd" ]] || fail 'Run scripts/build.sh first.'
private_run
mkdir "$work/backup" "$work/keys"
printf 'Uncommitted changes\n\000\377' >"$work/draft"

# These CLI mutations return one object with one ID. Fail closed if the
# response has no usable ID. Credential material only goes to --out.
created_id() {
    local result id
    result=$("$bin/sandbox" --json "$@") || return 1
    id=$(sed -nE 's/^.*"id":"((vol|snap|dev)_[0-9a-f]{32})".*$/\1/p' <<<"$result")
    [[ -n $id ]] || fail 'Missing resource ID.'
    printf '%s\n' "$id"
}

start_server "$work/original" -backup-dir "$work/backup"
volume=$(created_id volume create scratch)
"$bin/sandbox" --json file put "$volume" draft.bin "$work/draft" >/dev/null
"$bin/sandbox" --json volume stop "$volume" >/dev/null
snapshot=$(created_id snapshot create "$volume")
"$bin/sandbox" volume export "$volume" --out "$work/backup/export" >/dev/null
device=$(created_id credential create tester --volume "$volume" --out "$work/device.token")
"$bin/sandbox" --token-file "$work/device.token" volume get "$volume" >/dev/null
"$bin/sandbox" --json credential revoke "$device" >/dev/null
stop_server

start_server "$work/original" -backup-dir "$work/backup"
"$bin/sandbox" volume get "$volume" >/dev/null
if "$bin/sandbox" --token-file "$work/device.token" volume get "$volume" 2>"$work/denied"; then
    fail 'Revoked credential still accepted.'
fi
grep -q 'HTTP 401' "$work/denied" || fail 'Expected an authentication rejection after restart.'
stop_server

cp "$work/original/recovery.key" "$work/keys/recovery.key"
start_server "$work/fresh" -backup-dir "$work/backup" -key-file "$work/keys/recovery.key"
imported=$(created_id volume import imported "$work/backup/export")
restored=$(created_id snapshot restore "$snapshot" restored)
[[ $imported != "$restored" && $imported != "$volume" && $restored != "$volume" ]] ||
    fail 'Restore must create new volumes.'
for copy in "$imported" "$restored"; do
    "$bin/sandbox" file get "$copy" draft.bin --out "$work/$copy" >/dev/null
    cmp "$work/draft" "$work/$copy"
done
stop_server
printf 'Rehearsal passed. Revocation survived restart. Both fresh restores matched byte for byte.\n'
