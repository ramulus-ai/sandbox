#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/quickstart.sh [--pull] [--prebuilt] [--out NEW_REPORT_FILE]'
install_args=()
report="$PWD/build-report.txt"
while (( $# )); do
    case $1 in
        --help) echo "$usage"; exit ;;
        --pull|--prebuilt) install_args+=("$1") ;;
        --out) [[ -n ${2:-} ]] || fail "$usage"; report=$2; shift ;;
        *) fail "$usage" ;;
    esac
    shift
done

bin="$HOME/.local/lib/ramulus-sandbox"
data="$HOME/.local/share/ramulus-sandbox"
[[ ! -e "$report" && ! -L "$report" ]] || fail 'Report already exists. Choose --out with a new path.'
report_dir=$(dirname -- "$report")
[[ -d "$report_dir" && -w "$report_dir" && -x "$report_dir" ]] ||
    fail 'Choose an existing writable directory for the report.'
[[ ! -e "$data" && ! -L "$data" ]] || fail 'Existing state found. Follow deploy/README.md to resume safely.'

"$root/scripts/install.sh" "${install_args[@]}"
mkdir -p -- "$HOME/.local/share"
mkdir -- "$data"
private_run
start_server "$data" -image alpine:3.22
"$bin/sandbox" demo --wait-timeout 2m --out "$report"
cat <"$report"
stop_server
printf '\nDemo server stopped. Private state retained in %s\n' "$data"
printf 'Start again with "$HOME/.local/lib/ramulus-sandbox/sandboxd" and press Ctrl-C to stop.\n'
printf 'See deploy/README.md for the optional user service and backups.\n'
