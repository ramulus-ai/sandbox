#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/install.sh [--pull] [--prebuilt]'
pull=0
prebuilt=0
for option in "$@"; do
    case "$option" in
        --help) echo "$usage"; exit ;;
        --pull) pull=1 ;;
        --prebuilt) prebuilt=1 ;;
        *) fail "$usage" ;;
    esac
done
require_linux_user
if (( prebuilt )); then
    (cd "$root/bin" && sha256sum -c SHA256SUMS) || fail 'Check the trusted binary bundle or build from source.'
else
    require_source
fi

[[ ${HOME:-} == /* && -d "$HOME" ]] || fail 'Set HOME to an existing absolute directory.'
parent="$HOME/.local/lib"
dest="$parent/ramulus-sandbox"
[[ ! -e "$dest" && ! -L "$dest" ]] ||
    fail "Install location already exists. See deploy/README.md for upgrades."

check_space() {
    local dir=$1 free
    while [[ ! -d "$dir" ]]; do dir=$(dirname -- "$dir"); done
    free=$(df -Pk "$dir" | awk 'NR == 2 {print $4}')
    [[ $free =~ ^[0-9]+$ ]] || fail "Cannot check free space in $dir."
    (( free >= 1048576 )) || fail "Free at least 1 GiB on the filesystem containing $dir."
}

check_space "$parent"
check_space "$HOME/.local/share/ramulus-sandbox"
command -v docker >/dev/null || fail 'Install the Docker CLI and configure a local Linux engine.'
endpoint=$(timeout 10 docker context inspect --format '{{.Endpoints.docker.Host}}') ||
    fail 'Check the active Docker context.'
[[ $endpoint == unix:///* ]] || fail 'Select a local Docker Unix socket before installing.'
unset DOCKER_CONTEXT
export DOCKER_HOST="$endpoint"
timeout 10 docker info --format '{{.ServerVersion}}' >/dev/null ||
    fail 'Start the local Docker Engine and check this account’s socket access.'

image=alpine:3.22
if ! timeout 10 docker image inspect "$image" >/dev/null 2>&1; then
    (( pull )) ||
        fail "Preload $image with docker load, or rerun with --pull to allow a download."
    timeout 180 docker pull "$image" || fail "Could not pull $image. Check the registry and Docker storage."
fi

# Check the actual binaries and engine before publishing either executable.
mkdir -p -- "$parent"
private_run "$parent"
# Small machines often use a limited tmpfs for /tmp. Keep build scratch
# beside the staged binaries unless the caller selected a temporary path.
export TMPDIR="${TMPDIR:-$work}"
export GOTMPDIR="${GOTMPDIR:-$TMPDIR}"
if (( prebuilt )); then
    install -m 700 "$root/bin/sandbox" "$root/bin/sandboxd" "$work/"
else
    "$root/scripts/build.sh" "$work"
fi
"$work/sandboxd" -check -image "$image"
mv -nT -- "$work" "$dest"
[[ ! -d "$work" ]] || fail 'Another install won the race. Existing files kept.'
work=
printf 'Installed sandbox and sandboxd in %s\n' "$dest"
