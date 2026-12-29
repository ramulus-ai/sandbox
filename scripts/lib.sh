#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Shared by the standalone Sandbox scripts.

set -euo pipefail
umask 077
unset CDPATH SANDBOX_URL SANDBOX_TOKEN SANDBOX_TOKEN_FILE SANDBOXD_TEST_BIN
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

# Never select a parent workspace, download a toolchain or fetch dependencies.
export GOWORK=off GOENV=off GOFLAGS= GOTOOLCHAIN=local CGO_ENABLED=0
export GOPROXY=off GONOPROXY=none GOSUMDB=off GOVCS='*:off'

fail() {
    printf 'Sandbox: %s\n' "$*" >&2
    exit 1
}

require_source() {
    [[ -f "$root/go.mod" && -d "$root/cmd/sandboxd" && -d "$root/cmd/sandbox" ]] ||
        fail 'Use the complete standalone Sandbox source tree.'
    command -v go >/dev/null || fail 'Install Go 1.25 or later and put go on PATH.'
}

require_linux_user() {
    [[ $(uname -s) == Linux ]] || fail 'Use a Linux machine with a local Docker Engine.'
    [[ $EUID != 0 && $(id -g) != 0 ]] || fail 'Run as a non-root user with a non-root primary group.'
}

stop_server() {
    local pid=$server_pid
    server_pid=
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid"
}

cleanup_run() {
    local status=$?
    trap - EXIT
    trap '' INT TERM HUP
    if [[ -n "$server_pid" ]] && ! stop_server; then
        printf 'Sandbox server did not exit cleanly.\n' >&2
        status=1
    fi
    if [[ -n "$work" ]]; then rm -rf -- "$work"; fi
    exit "$status"
}

private_run() {
    server_pid=
    work=$(mktemp -d "${1:-${TMPDIR:-/tmp}}/sandbox.XXXXXXXX")
    trap cleanup_run EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
}

# Only use the ephemeral loopback address announced by this child. An unrelated
# service on the default port must never receive a token or a demo request.
start_server() {
    local data=$1 url deadline=$((SECONDS + 15))
    shift
    # Clear the previous listener in the parent, before the child can run.
    : >"$work/server.log"
    unset SANDBOX_URL SANDBOX_TOKEN_FILE
    "$bin/sandboxd" -listen 127.0.0.1:0 -data "$data" "$@" 2>>"$work/server.log" &
    server_pid=$!
    while (( SECONDS < deadline )); do
        kill -0 "$server_pid" 2>/dev/null || break
        url=$(sed -nE 's|^.*Open (http://127\.0\.0\.1:[0-9]+) .*|\1|p' "$work/server.log")
        if [[ -n "$url" ]] && timeout 1 "$bin/sandbox" --url "$url" health >/dev/null 2>&1; then
            export SANDBOX_URL="$url" SANDBOX_TOKEN_FILE="$data/admin.token"
            return 0
        fi
        sleep 0.1
    done
    stop_server || true
    cat "$work/server.log" >&2
    fail 'The local server failed to become healthy within 15 seconds.'
}
