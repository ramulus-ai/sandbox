#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Offline rehearsal using only fresh local builds and a disposable signing key.
source "$(dirname -- "$0")/lib.sh" || exit 1
usage='Usage: scripts/test-attestation.sh sbom sandbox|team KIT_SBOM.json RELEASE_SBOM.json
   or: scripts/test-attestation.sh node amd64|arm64
   or: scripts/test-attestation.sh team PLATFORM RUNTIME_DIRECTORY OFFLINE_KIT.tar.gz'

# Read existing inventories with local Node. This check needs no build or packet preparation.
check_inventory_scopes() {
    node --input-type=module - "$@" <<'NODE'
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const [kind, kitPath, releasePath] = process.argv.slice(2)
const kit = JSON.parse(readFileSync(kitPath, "utf8"))
const release = JSON.parse(readFileSync(releasePath, "utf8"))
const team = kind === "team"
assert.deepEqual(release.dependencies, kit.dependencies)
assert.equal(release.components.length, kit.components.length + (team ? 0 : 3))
function member(bom, name) {
  const matches = bom.components.filter((item) => item.name === name)
  assert.equal(matches.length, 1, name)
  return matches[0]
}
for (const [name, kitRequired, runtime] of [
  ["pg", true, team],
  ["hono", true, team],
  ["zod", true, true],
  ["vite", true, true],
  ["@xterm/xterm", true, true],
  ["Node.js", false, team],
  ["pnpm", false, false],
  ["typescript", false, false],
]) {
  const original = member(kit, name)
  assert.equal(original.scope, kitRequired ? "required" : "excluded", name)
  const expected = { ...original, scope: runtime ? "required" : "excluded" }
  assert.deepEqual(member(release, name), expected, name)
}
console.log(`Checked ${kind} runtime scopes against the combined developer kit.`)
NODE
}

kind=${1:-}
case "$kind:$#" in
    sbom:4)
        [[ $2 == sandbox || $2 == team ]] || fail "$usage"
        check_inventory_scopes "$2" "$3" "$4"
        exit 0 ;;
    node:2)
        [[ $2 == amd64 || $2 == arm64 ]] || fail "$usage"
        arch=$2
        platform=linux/$arch ;;
    team:4)
        platform=$2
        runtime=$(cd -- "$3" && pwd -P)
        kit=$4
        [[ -f $kit && -s $runtime/source.tar.gz ]] || fail "$usage" ;;
    *) fail "$usage" ;;
esac
require_source
command -v openssl >/dev/null || fail 'OpenSSL is required.'
other=linux/amd64
if [[ $platform == linux/amd64 ]]; then other=linux/arm64; fi

temp=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
[[ $temp != "$root" && $temp != "$root"/* ]] || fail 'Choose a TMPDIR outside the source tree.'
private_run "$temp"
unset GOOS GOARCH
export HOME="$work" TMPDIR="$work" GOTMPDIR="$work" COPYFILE_DISABLE=1
export GOCACHE="${GOCACHE:-$work/go-cache}" RANDFILE="$work/.rnd"
bundle="$root/scripts/bundle-$kind.sh"
attest="$root/scripts/attest.sh"
packet="$work/packet"
node="$work/original/node"
public="$work/public.pem"
private="$work/private.pem"

reject() {
    local reason=$1
    shift
    if "$@" >"$work/denial" 2>&1; then fail "Accepted $reason."; fi
    if [[ $1 == "$attest" ]]; then
        grep -q '^Sandbox release check failed:' "$work/denial" || fail "Verifier did not run for $reason."
    fi
}

sha256() {
    openssl dgst -sha256 <"$1" | awk '{print $NF}'
}

binaries=(dedicated/sandbox-node storage/sandbox-node storage/sandbox-store)
checksums() {
    local name digest
    for name in "${binaries[@]}" source.tar.gz; do
        digest=$(sha256 "$node/$name")
        printf '%s  %s\n' "$digest" "$name"
    done
}

mkdir "$packet" "$work/original"
if [[ $kind == team ]]; then
    "$bundle" "$runtime" "$packet/team.tar.gz" >/dev/null
    cp "$kit" "$packet/offline.tar.gz"
    source_hash=$(sha256 "$runtime/source.tar.gz")
else
    "$bundle" "$arch" "$packet/node.tar.gz" >/dev/null
    "$bundle" "$arch" "$work/rebuild.tar.gz" >/dev/null
    cmp "$packet/node.tar.gz" "$work/rebuild.tar.gz"
    printf 'preserve\n' >"$work/rebuild.tar.gz"
    reject 'an existing bundle path' "$bundle" "$arch" "$work/rebuild.tar.gz"
    printf 'preserve\n' | cmp - "$work/rebuild.tar.gz"
    tar -xzf "$packet/node.tar.gz" -C "$work/original"
    checksums | cmp - "$node/SHA256SUMS"
    source_hash=$(sha256 "$node/source.tar.gz")
fi

revision=0123456789abcdef0123456789abcdef01234567
identity=("$packet" "$kind-rehearsal" "$revision")
args=("${identity[@]}" "$platform" "$source_hash")
wrong=$(printf '%064d' 0)
reject 'the wrong platform' "$attest" "$kind-prepare" "${identity[@]}" "$other" "$source_hash"
reject 'the wrong source digest' "$attest" "$kind-prepare" "${identity[@]}" "$platform" "$wrong"
"$attest" "$kind-prepare" "${args[@]}" >/dev/null
[[ -s $packet/sbom.json && -s $packet/provenance.json ]] || fail 'Missing attestation records.'
if [[ $kind == team ]] && command -v node >/dev/null; then
    check_inventory_scopes team "$runtime/sbom.cdx.json" "$packet/sbom.json"
fi

# Simulate independent approval only for this synthetic candidate.
approved=$(sha256 "$packet/provenance.json")
openssl genrsa -out "$private" 3072 2>/dev/null || fail 'Test key generation failed.'
openssl rsa -in "$private" -pubout -out "$public" 2>/dev/null || fail 'Public key export failed.'
reject 'an unapproved digest' "$attest" "$kind-sign" "${args[@]}" "$public" "$private" "$wrong"
"$attest" "$kind-sign" "${args[@]}" "$public" "$private" "$approved" >/dev/null
rm "$private"
openssl dgst -sha256 -verify "$public" -signature "$packet/provenance.sig" "$packet/provenance.json" >/dev/null
"$attest" "$kind-verify" "${args[@]}" "$public" >/dev/null
reject 'a different candidate' "$attest" "$kind-verify" "$packet" other "$revision" "$platform" "$source_hash" "$public"

cp "$packet/sbom.json" "$work/saved.json"
printf '\n' >>"$packet/sbom.json"
reject 'a modified SBOM' "$attest" "$kind-verify" "${args[@]}" "$public"
mv "$work/saved.json" "$packet/sbom.json"

mv "$packet/$kind.tar.gz" "$work/original.tar.gz"
printf 'wrong payload\n' >"$packet/$kind.tar.gz"
reject 'a substituted signed archive' "$attest" "$kind-verify" "${args[@]}" "$public"
grep -q 'wrong digest' "$work/denial" || fail 'Expected digest rejection before archive inspection.'
mv "$work/original.tar.gz" "$packet/$kind.tar.gz"

out="$work/unpacked"
mkdir "$out"
printf 'preserve\n' >"$out/marker"
reject 'an existing directory' "$attest" "$kind-unpack" "${args[@]}" "$public" "$out"
printf 'preserve\n' | cmp - "$out/marker"
rm "$out/marker"
rmdir "$out"
mv "$packet/provenance.sig" "$work/saved.sig"
# Preserve the RSA-3072 signature length while replacing its contents.
printf '%0384d' 0 >"$packet/provenance.sig"
reject 'a forged signature' "$attest" "$kind-verify" "${args[@]}" "$public"
reject 'unpacking with a forged signature' "$attest" "$kind-unpack" "${args[@]}" "$public" "$out"
[[ ! -e $out ]] || fail 'A rejected packet left an installation.'
mv "$work/saved.sig" "$packet/provenance.sig"
"$attest" "$kind-unpack" "${args[@]}" "$public" "$out" >/dev/null

if [[ $kind == team ]]; then
    cmp "$out/offline.tar.gz" "$kit"
    cmp "$out/source.tar.gz" "$runtime/source.tar.gz"
    cmp "$out/team/sbom.cdx.json" "$runtime/sbom.cdx.json"
    [[ -x $out/team/control && -x $out/team/node ]] || fail 'Missing team executable.'
    "$bundle" "$out/team" "$work/rebuilt.tar.gz" >/dev/null
    cmp "$packet/team.tar.gz" "$work/rebuilt.tar.gz"
    rm "$packet"/{team.tar.gz,provenance.json,provenance.sig,sbom.json}
    # Keep the original runtime and developer kit unchanged. Exercise a
    # mutation before approval, bypassing the builder's own path filters.
    check_mutation() {
        tar -cf - -C "$out" team | gzip -1 >"$packet/team.tar.gz"
        reject "$1" "$attest" team-prepare "${args[@]}"
        rm "$packet/team.tar.gz"
    }
    dep="$out/team/apps/control-plane/node_modules/hono"
    [[ -L $dep ]] || fail 'Missing application dependency.'
    link=$(readlink "$dep")
    rm "$dep"
    ln -s ../../../../outside "$dep"
    reject 'packaging an escaping link' "$bundle" "$out/team" "$work/rejected.tar.gz"
    check_mutation 'an escaping link'
    grep -q 'unsafe production dependency link' "$work/denial" || fail 'Unexpected link rejection.'
    rm "$dep"
    ln -s "$link" "$dep"
    printf '\n' >>"$dep/package.json"
    check_mutation 'a changed installed dependency'
    grep -q 'mismatched team file' "$work/denial" || fail 'Unexpected dependency rejection.'
    printf 'Offline team attestation rehearsal passed for %s.\n' "$platform"
    exit 0
fi

diff -qr "$node" "$out/node"
for name in "${binaries[@]}"; do
    [[ -x $out/node/$name && ! -L $out/node/$name ]] || fail "Invalid executable $name."
done
rm -r -- "$out" "$packet"

# Reuse one tree and test each mutation before signing, without a stale outer digest.
repack() {
    mkdir "$packet"
    tar -cf - -C "$work/original" node | gzip -1 >"$packet/node.tar.gz"
}

reject_payload() {
    repack
    reject "$1" "$attest" node-prepare "${args[@]}"
    rm "$packet/node.tar.gz"
    rmdir "$packet"
}

# Confirm the local tar writer produces an acceptable control archive.
repack
"$attest" node-prepare "${args[@]}" >/dev/null
rm -r -- "$packet"
printf 'extra\n' >"$node/extra"
reject_payload 'an unexpected member'
rm "$node/extra"
mv "$node/LICENSE" "$work/LICENSE"
reject_payload 'a missing license'
ln -s THIRD_PARTY_NOTICES.md "$node/LICENSE"
reject_payload 'a symbolic link'
rm "$node/LICENSE"
mv "$work/LICENSE" "$node/LICENSE"
sed "1s/^[^ ]*/$wrong/" "$node/SHA256SUMS" >"$work/modified-sums"
mv "$work/modified-sums" "$node/SHA256SUMS"
reject_payload 'an altered checksum list'
mv "$node/dedicated/sandbox-node" "$work/dedicated"
mv "$node/storage/sandbox-node" "$node/dedicated/sandbox-node"
mv "$work/dedicated" "$node/storage/sandbox-node"
checksums >"$node/SHA256SUMS"
reject_payload 'swapped node roles with refreshed checksums'
printf 'Offline node attestation rehearsal passed for linux/%s.\n' "$arch"
