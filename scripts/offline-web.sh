#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: scripts/offline-web.sh pack NEW_ARCHIVE.tar.gz | repack TRUSTED_KIT.tar.gz EXPECTED_SHA256 NEW_ARCHIVE.tar.gz | verify ARCHIVE.tar.gz [NEW_OUTPUT_DIRECTORY] | control ARCHIVE.tar.gz NEW_OUTPUT_DIRECTORY SOURCE.tar.gz'
[[ ($# == 2 && $1 == pack) || ($# == 4 && $1 == repack) || (($# == 2 || $# == 3) && $1 == verify) || ($# == 4 && $1 == control) ]] || fail "$usage"
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
action=$1
archive=$(cd -- "$(dirname -- "$2")" && pwd -P)/$(basename -- "$2")
out=${3:-}
reuse=
if [[ $action == repack ]]; then
    [[ -f $archive && ! -L $archive && $3 =~ ^[0-9a-f]{64}$ ]] || fail 'Provide a trusted kit and its independent SHA-256 digest.'
    reuse=$archive
    trusted=$3
    archive=$(cd -- "$(dirname -- "$4")" && pwd -P)/$(basename -- "$4")
    out=
    action=pack
fi
if [[ $action == control ]]; then
    corresponding=$(cd -- "$(dirname -- "$4")" && pwd -P)/$(basename -- "$4")
    [[ -s $corresponding && -f $corresponding ]] || fail "Missing corresponding source."
fi
if [[ -n $out ]]; then
    out=$(cd -- "$(dirname -- "$out")" && pwd -P)/$(basename -- "$out")
    [[ ! -e $out && ! -L $out ]] || fail "Choose a new output directory."
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/sandbox-offline.XXXXXXXX")
work=$(cd "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
kit="$work/offline-web"
src="$work/src"
mkdir "$src" "$work/home" "$work/tmp" "$work/bin"

sha() {
    if command -v sha256sum >/dev/null; then sha256sum < "$1" | cut -d' ' -f1
    else shasum -a 256 < "$1" | cut -d' ' -f1
    fi
}
# Node and pnpm never inherit the user's HOME, tokens, registry, proxy, hooks
# or global package manager configuration. Build tasks see only this PATH.
run_clean() {
    env -i HOME="$work/home" TMPDIR="$work/tmp" PATH="$work/bin:/usr/bin:/bin" \
        CI=true GOMAXPROCS=2 RAYON_NUM_THREADS=2 TZ=UTC LC_ALL=C \
        COREPACK_ENABLE_NETWORK=0 npm_config_userconfig=/dev/null npm_config_globalconfig=/dev/null \
        npm_config_manage_package_manager_versions=false npm_config_update_notifier=false \
        npm_config_offline=true npm_config_registry=http://127.0.0.1:1/ "$@"
}
# Keep development packages and build caches outside the service tree.
build_control() {
    local runtime="$work/control" released="$work/released"
    mkdir -p "$runtime/apps/control-plane" "$runtime/packages/control" "$released"
    cp "$corresponding" "$runtime/source.tar.gz"
    tar -xzf "$runtime/source.tar.gz" -C "$released" --no-same-owner
    run_clean node scripts/third-party.mjs --check-source "$released/sandbox"
    cp package.json pnpm-lock.yaml pnpm-workspace.yaml THIRD_PARTY_NOTICES.md "$runtime/"
    cp apps/control-plane/package.json "$runtime/apps/control-plane/"
    cp packages/control/package.json "$runtime/packages/control/"
    cp -R packages/control/src "$runtime/packages/control/"
    cp -R apps/control-plane/{migrations,dist} "$runtime/apps/control-plane/"
    cp -R internal/web/ui "$runtime/ui"
    cp -R "$released/sandbox/"{LICENSE,LICENSES} "$runtime/"
    cp "$kit/"{node,node-LICENSE,sbom.cdx.json} "$runtime/"
    cd "$runtime"
    run_clean "${install[@]}" --filter '@sandbox/control-plane...' --prod --offline
    # pnpm's installation metadata can name absolute build and store directories.
    rm -f node_modules/.modules.yaml node_modules/.pnpm-workspace-state-v1.json
    cat >control <<'LAUNCHER'
#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
base=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
export SANDBOX_SOURCE_ARCHIVE="$base/source.tar.gz" SANDBOX_UI_DIR="$base/ui"
exec "$base/node" "$base/apps/control-plane/dist/main.js" "$@"
LAUNCHER
    chmod 700 control node
    run_clean ./node --input-type=module <<'CHECK'
import assert from "node:assert/strict"
import { readdirSync, realpathSync, readlinkSync } from "node:fs"
import { isAbsolute, resolve, sep } from "node:path"
import { createApp } from "./apps/control-plane/dist/index.js"
import "./apps/control-plane/dist/operator.js"

const root = realpathSync(".") + sep
for (const entry of readdirSync(".", { recursive: true, withFileTypes: true })) {
  if (!entry.isSymbolicLink()) continue
  const link = resolve(entry.parentPath, entry.name)
  assert(!isAbsolute(readlinkSync(link)) && realpathSync(link).startsWith(root), "Nonportable runtime link")
}
assert.equal(typeof createApp, "function")
CHECK
    mkdir "$out"
    cp -R . "$out/"
    printf 'Offline control plane ready in %s\n' "$out"
}
if [[ $action == pack ]]; then
    [[ ! -e $archive && ! -L $archive && ! -e $archive.sha256 && ! -L $archive.sha256 ]] || fail "Choose a new archive name."
    if [[ -n $reuse ]]; then
        cp "$reuse" "$work/previous.tar.gz"
        [[ $(sha "$work/previous.tar.gz") == "$trusted" ]] || fail 'Previous kit digest mismatch.'
        tar -xzf "$work/previous.tar.gz" -C "$work" --no-same-owner
        [[ -x $kit/node && ! -L $kit/node ]] || fail "Missing bundled Node."
    else
        mkdir "$kit"
        node_path=$(env -i PATH="$PATH" node -p 'process.execPath')
        license=${NODE_LICENSE:-$(dirname "$node_path")/../LICENSE}
        [[ -s $license ]] || fail "Set NODE_LICENSE to the license file for this Node distribution."
        cp "$node_path" "$kit/node"
        chmod 700 "$kit/node"
        cp "$license" "$kit/node-LICENSE"
        env -i HOME="$work/home" PATH="$PATH" curl -q --proto '=https' --fail --silent --show-error --max-time 180 --retry 2 \
            https://registry.npmjs.org/pnpm/-/pnpm-10.28.1.tgz -o "$kit/pnpm.tgz"
    fi
else
    [[ -f $archive && -f $archive.sha256 ]] || fail "Provide the archive and its trusted .sha256 sidecar."
    read -r expected _ < "$archive.sha256"
    [[ $expected =~ ^[0-9a-f]{64}$ && $(sha "$archive") == "$expected" ]] || fail "Offline archive digest mismatch."
    tar -xzf "$archive" -C "$work" --no-same-owner
    [[ -x $kit/node && ! -L $kit/node ]] || fail "Missing bundled Node."
fi
[[ $(sha "$kit/pnpm.tgz") == 52128de921542b1faa91c4c7dec5e88c5736ccb6006b879401e90db275ee4719 ]] || fail "Unexpected pnpm archive."
tar -xzf "$kit/pnpm.tgz" -C "$work" --no-same-owner
ln -s "$kit/node" "$work/bin/node"
ln -s "$work/package/bin/pnpm.cjs" "$work/bin/pnpm"
run_clean node "$root/scripts/third-party.mjs" --stage "$src"
cd "$src"
[[ $(run_clean pnpm --version) == 10.28.1 ]] || fail "Unexpected pnpm version."
install=(pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --verify-store-integrity
    --store-dir "$kit/store" --package-import-method=copy --network-concurrency=2 --child-concurrency=2)
if [[ $action == pack ]]; then
    if [[ -n $reuse ]]; then
        run_clean node scripts/third-party.mjs --validate-dependencies "$kit"
        run_clean "${install[@]}" --offline
    else
        run_clean env npm_config_offline=false npm_config_registry=https://registry.npmjs.org/ "${install[@]}"
    fi
    cp "$work/package/LICENSE" "$kit/pnpm-LICENSE"
    cp LICENSES/web-notices.txt "$kit/"
else
    run_clean node scripts/third-party.mjs --validate "$kit"
    run_clean "${install[@]}" --offline
fi
run_clean node scripts/third-party.mjs --check
run_clean pnpm run build
if [[ $action == pack ]]; then
    # Retain only content-addressed blobs and package indexes from this run.
    if [[ -d $kit/store/v10/projects ]]; then mv "$kit/store/v10/projects" "$work/projects"; fi
    run_clean node scripts/third-party.mjs --seal "$kit"
    if [[ -n $reuse ]]; then
        run_clean node scripts/third-party.mjs --validate "$kit"
        run_clean node scripts/third-party.mjs --compare "$kit" "$root/internal/web/ui"
    fi
    if [[ $(uname -s) == Darwin ]]; then
        flags=(--format pax --uid 0 --gid 0 --uname root --gname root --no-mac-metadata --no-xattrs --no-acls)
    else
        flags=(--format=gnu --numeric-owner --owner=0 --group=0 --mtime=@0 --sort=name)
    fi
    COPYFILE_DISABLE=1 tar -C "$work" "${flags[@]}" -czf "$work/bundle" offline-web
    (set -C; cat "$work/bundle" > "$archive")
    checksum=$(sha "$archive")
    (set -C; printf '%s  %s\n' "$checksum" "$(basename "$archive")" > "$archive.sha256")
    printf 'Developer kit created, %s bytes\n' "$(wc -c < "$archive")"
else
    run_clean node scripts/third-party.mjs --compare "$kit" "$root/internal/web/ui"
    if [[ $action == control ]]; then
        build_control
    elif [[ -n $out ]]; then
        mkdir "$out"
        for dir in internal/web/ui apps/*/dist packages/*/dist api/contracts/dist sdk/typescript/dist examples/typescript/dist; do
            [[ -d $dir ]] || continue
            mkdir -p "$out/$(dirname "$dir")"
            cp -R "$dir" "$out/$dir"
        done
        cp "$kit/"{manifest.json,outputs.json,sbom.cdx.json,tool-notices.txt,web-notices.txt} "$out/"
    fi
fi
