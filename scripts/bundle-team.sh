#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/bundle-team.sh RUNTIME_DIRECTORY NEW_OUTPUT.tar.gz'
[[ $# == 2 && -n $1 && $2 == *.tar.gz ]] || fail "$usage"
source "$root/scripts/pack-release.sh"

# A trailing slash or /. must not hide a symlink at the runtime root.
runtime=$1
while [[ $runtime == */ || $runtime == */. ]]; do runtime=${runtime%/*}; done
[[ -d $runtime && ! -L $runtime ]] || fail 'Use a directory produced by offline-web.sh control.'
runtime=$(cd -P -- "$runtime" && pwd -P)
prepare_release "$2" "$runtime"
pack_release team "$runtime"
