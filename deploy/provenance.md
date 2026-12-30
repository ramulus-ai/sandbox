<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Verify a Sandbox release offline

Use one packet for each candidate, artifact type and target. For node and control plane packages, follow [Node and team releases](#node-and-team-releases). Keep the packet separate from the application, the [operational review packet](README.md#history-profile-and-signed-operational-evidence) and all keys. Keep an **independently trusted copy** of [attest.sh](../scripts/attest.sh) and the release public key. Running a verifier from the download before authenticating it would give the download control over the check.

The verification station needs Bash, a trusted local Go 1.25 or later and system OpenSSL with RSA and SHA-256 support. The script builds its embedded archive and JSON checker using only the Go standard library, with module downloads, toolchain selection from the network and CGO disabled. No Docker, Node, package registry or running service is needed. Neither the normal Go build nor installation invokes this release tool.

Use an unprivileged account and a private, executable temporary directory with room for copies of all three archives. Use trusted parent directories. Keep the packet read-only during verification. Keep keys in separately controlled regular files outside the packet and source tree. Pin the PKIX PEM public key through an authenticated channel. Use an RSA key of at least 3072 bits. Plan independent key rotation and revocation checks before disconnecting the station.

## Verify a standalone release before unpacking

Obtain the expected identity independently from the release approval record. Never derive these expectations or the public key from an unauthenticated packet.

| Bash variable | Required value |
| --- | --- |
| `packet` | Directory containing exactly the six regular files listed below |
| `candidate` | Unique release candidate identifier, 1–96 ASCII characters, starting with a letter or digit, then letters, digits, dots, underscores, plus signs or hyphens |
| `revision` | Full source revision, 40 or 64 lowercase hex digits |
| `target` | `linux/amd64` or `linux/arm64` |
| `image` | Approved platform image SHA-256, 64 lowercase hex digits without the prefix |
| `public` | Independently trusted release public key file |
| `destination` | A new directory under a private parent, outside the packet |

Run these commands from the trusted verifier's source root. Use `verify` for inspection alone. The separate `unpack` command performs all checks again and extracts only the authenticated snapshot. Stop on any nonzero exit.

```bash
set -eu
identity=("$packet" "$candidate" "$revision" "$target" "$image")
bash scripts/attest.sh verify "${identity[@]}" "$public"
bash scripts/attest.sh unpack "${identity[@]}" "$public" "$destination"
```

| Packet file | What is checked |
| --- | --- |
| `provenance.sig` | Exact-length detached RSA PKCS#1 v1.5 signature over the exact `provenance.json` bytes using SHA-256 |
| `provenance.json` | Format, candidate, source revision, Linux target, image digest, Go toolchain, file digests, dependency metadata and license inventory digests |
| `bundle.tar.gz` | Both Go executables, Go build settings, target, command paths, absence of external Go modules, internal checksums and agreement with the source tree |
| `source.tar.gz` | Matching source and executable bits, module declaration, required build files, licenses, lockfile and all declared web inputs and embedded web outputs |
| `offline.tar.gz` | Developer platform, pinned manager, Node version, tools, notices, complete kit file hashes, package indexes, build input and output manifests and kit SBOM |
| `sbom.json` | Regenerated CycloneDX 1.6 inventory matching this bundle, both commands, Go runtime and standard library, developer kit, versioned leaf artwork and locked registry packages |

The verifier authenticates the statement before parsing it. It checks the expected identity and every outer SHA-256 before inspecting archive entries. It then reconstructs the statement and SBOM and requires exact byte matches. The SBOM records the bundle digest in `metadata.component.hashes`. The properties `sandbox:target` and `sandbox:platform` identify the Linux runtime and developer host respectively.

Read `scope` relative to the application named in each release's `sbom.json`. The offline kit's `sbom.cdx.json` covers all workspaces together. Both release inventories retain every kit component, hash, usage label, license, attribution note and dependency edge. The release adds the source revision to the leaf artwork. An `excluded` component remains available for offline development.

| Component or `sandbox:usage` | Standalone | Team |
| --- | --- | --- |
| Browser, browser helper (including Vite) and leaf artwork | required | required |
| Control plane only, including `pg` and `hono` | excluded | required |
| Node.js | excluded | required |
| pnpm, build and test tools, SDK and examples only | excluded | excluded |

A package shared by several workspaces is required if any listed use runs in that application. For example, `zod` is required by both. The standalone SBOM also marks `sandbox`, `sandboxd` and the Go runtime and standard library as required. The separate Linux node packet contains the three worker and storage commands and their Go runtime in its SBOM.

Prepare a fresh standalone packet if an earlier inventory marked control-plane-only packages as required. The corrected scopes change the bytes of `sbom.json` and its digest in `provenance.json`. Keep the original packet and its matching verifier for rollback.

To spot-check prepared inventories with local Node 24, set `rebuilt` to the output directory of the matching offline rebuild and `packet` to the corresponding packet directory. Run the applicable command from the reviewed source root. Both commands read only the two JSON files.

```sh
scripts/test-attestation.sh sbom sandbox "$rebuilt/sbom.cdx.json" "$packet/sbom.json"
scripts/test-attestation.sh sbom team "$rebuilt/sbom.cdx.json" "$packet/sbom.json"
```

The checker accepts one gzip stream per archive, rooted at `sandbox/` or `offline-web/` as appropriate. It rejects links, special members, duplicate paths, traversal and unexpected roots. Limits per archive are 1 GiB compressed, 2 GiB expanded, 50,000 entries, 512 bytes per name and 512 MiB per file. Inspected binaries and individual metadata inputs have a 64 MiB limit. Only regular files are written, with owner-only permissions. The packet, existing destinations and original installation remain untouched.

After successful unpacking, `$destination/sandbox/` contains the source and `bin/`. The adjacent `source.tar.gz` and `offline.tar.gz` are verified copies. `offline.tar.gz.sha256` is derived from the authenticated digest. The verifier never invokes a downloaded tool or installer. On a matching, disconnected developer host, verify the [offline rebuild](offline-web.md) from that directory. On the target, independently verify the actual preloaded image digest before using the [prebuilt installation procedure](README.md#install-a-binary-bundle).

```bash
(
  cd "$destination/sandbox"
  bash scripts/offline-web.sh verify ../offline.tar.gz ../rebuilt
)
```

If verification fails, quarantine the packet, retain the failure log and request the matching set. Keep the last verified installation available. Do not bypass the check by unpacking manually, accepting a replacement public key from the same download or enabling registry access.

## Prepare and sign a standalone candidate

1. Build from a clean reviewed revision. Record build host, tool versions, exact commands, target, immutable image digest, sizes and times. Produce `bundle.tar.gz` with `scripts/bundle.sh`. Capture `source.tar.gz` from that build's anonymous source endpoint and compare it with `sandboxd -source` from the trusted build. Compare the archive file list with the reviewed source manifest.
2. Produce `offline.tar.gz` using [offline-web.sh](offline-web.md) on the selected developer platform. Verify an empty-cache disconnected rebuild and compare the regenerated assets and both rebuilt Go binaries. Retain the results. Keep the kit's original checksum sidecar with build evidence outside the packet.
3. Start a new private `packet` directory containing only these three archives. Use the same identity array as above. The preparation step inspects the trusted build inputs, adds the SBOM and unsigned provenance, and reports the SHA-256 of the statement.

```bash
bash scripts/attest.sh prepare "${identity[@]}"
```

4. Have a separate reviewer compare the generated records with the approved revision, release candidate, artifacts, source availability, image, license grants and rebuild evidence. Record the exact approved statement digest separately. Transfer the five files to the offline signing station. Supply `approved` from that independent record and `private` as the external private key filename. Keep private material and passphrases out of command arguments, environment variables, scripts, logs, packages and CI. OpenSSL controls private key access.
5. Only an authorized signer may perform the signing step. The script rechecks the approval digest, metadata and artifacts before asking OpenSSL to sign. It checks the result with the pinned public key before creating `provenance.sig`. All output names must be new. Use a fresh directory after a failed preparation.

```bash
bash scripts/attest.sh sign "${identity[@]}" "$public" "$private" "$approved"
bash scripts/attest.sh verify "${identity[@]}" "$public"
```

A signature binds bytes to a key. It does not prove that the declared revision produced the executables, that the builder was uncompromised, that the signing key remains authorized, or that a release is current. Keep a protected record of approved identities and statement digests to prevent replay or reuse of a candidate name. Verify the selected image, environment, source correspondence, license grants and reproducible build independently. The image itself, engine, host OS and operational evidence are outside this packet. No command publishes, promotes or deploys a release.

## Node and team releases

The same independently trusted verifier handles two additional packet types. Each has a separate statement format. The last identity argument is the expected **source archive SHA-256** for both types. Obtain this digest from the reviewed build record. Verify a workload image separately before allowing execution. Keep the signing station, keys, review and approval process described above.

| Release | Inputs before preparation | Expected target | Verified output |
| --- | --- | --- | --- |
| Node | `node.tar.gz` | `linux/amd64` or `linux/arm64` | `node/` with source, licensing, checksums and three executables |
| Team | `team.tar.gz`, `offline.tar.gz` | Matching `linux/amd64`, `linux/arm64`, `darwin/amd64` or `darwin/arm64` | `team/` with the application and source, plus adjacent source, offline kit and derived kit checksum |

A recognized target identifies a format. Record actual native acceptance and operating system support separately for every release. Use a fresh packet and destination for each target. Keep developer kit checksum sidecars outside the packet. Preparation adds `sbom.json` and `provenance.json`. Authorized signing adds only `provenance.sig`.

### Build the Linux node package

Use a trusted source tree with the exact reviewed assets. Set `arch` to the target architecture. The builder uses the embedded source archive to compile the default and storage variants without network access. A hardware runner and guest require their own hardware review and are excluded.

```bash
set -eu
mkdir -m 700 "$packet"
scripts/bundle-node.sh "$arch" "$packet/node.tar.gz"
identity=("$packet" "$candidate" "$revision" "linux/$arch" "$source_sha256")
scripts/attest.sh node-prepare "${identity[@]}"
```

The checker pins the ELF architecture, Go command path, toolchain, module, build tags, trimpath and CGO settings. It compares notices with the corresponding source and checks the exact four-line checksum list. The CycloneDX inventory distinguishes `dedicated/sandbox-node`, `storage/sandbox-node` and `storage/sandbox-store`. Only the second program may carry the `sandbox_storage` tag. Require byte-for-byte rebuilds of all three from the embedded tree with the reviewed toolchain. Run the correct node variant for the selected trust domain.

### Build the team package

On the matching build host, use a trusted [offline kit](offline-web.md) and its checksum sidecar. Set `runtime` to a new directory. Use a separate packet outside that runtime. Pin the source digest from the same reviewed revision as the node release.

```bash
set -eu
scripts/offline-web.sh control "$kit" "$runtime" "$source_archive"
mkdir -m 700 "$packet"
scripts/bundle-team.sh "$runtime" "$packet/team.tar.gz"
cp "$kit" "$packet/offline.tar.gz"
identity=("$packet" "$candidate" "$revision" "$target" "$source_sha256")
scripts/attest.sh team-prepare "${identity[@]}"
```

The builder normalizes archive order, identities, times and permissions. The checker compares the Node executable header and digest with the target and kit, the launcher with its source, migrations and domain files with the source archive, and compiled outputs with the kit manifest. It regenerates the installed package file list from the kit indexes and checks content against the stored files. It checks the exact production links against the workspace declarations and dependency graph. The team release inventory includes the browser, Node.js and the control plane in its required scope. The nested `team/sbom.cdx.json` remains byte-for-byte identical to the combined kit inventory.

Only this packet format accepts symbolic links, and only at expected dependency locations. Verification compares their literal relative targets. Extraction creates the regular files first and the checked links last. No archive member is executed. Rebuild from the verified source and kit on a matching isolated host. Use `scripts/bundle-team.sh` again and compare the full archive before migration. Run the [team recovery checks](team-recovery.md) before opening admission.

### Approve and verify independently

Set `kind` to `node` or `team` and retain the corresponding identity above. On the offline signing station, use only the separately approved digest of the exact statement. A release candidate needs an authorized signing key.

```bash
scripts/attest.sh "$kind-sign" "${identity[@]}" "$public" "$private" "$approved"
```

On the verification station, reconstruct `identity` from the trusted approval record and the local packet directory. Pin the public key independently. A failure must leave the prior deployment in service. Unpack to a fresh directory.

```bash
set -eu
scripts/attest.sh "$kind-verify" "${identity[@]}" "$public"
scripts/attest.sh "$kind-unpack" "${identity[@]}" "$public" "$destination"
```

For isolated development checks, run `scripts/test-attestation.sh node arm64` or `scripts/test-attestation.sh node amd64`. For a locally built team runtime use `scripts/test-attestation.sh team "$target" "$runtime" "$kit"`. The rehearsal creates a disposable test key in private temporary storage, uses a synthetic revision, exercises refusal cases and checks the round trip. It discards the private key and all test signatures. Record these results separately from release approval.

## Rights, upgrade and recovery review

- Apply the [license map](../LICENSE) and [contribution rules](../CONTRIBUTING.md). Reconcile rights holder, employer authority, author, scope, revision, patent permissions, third-party notices and grant record for every core contribution. Confirm both AGPL-3.0-only and separate commercial licensing authority for the dual-license review. A sign-off alone is insufficient. Keep agreements private. Match the [core grant inventory](README.md#core-grant-inventory) to the exact paths in the authenticated source archive. Preserve Apache-2.0 boundaries for the independent API, SDK, CLI, examples and conformance tests.
- For a standalone release, reuse the six digests in `provenance.json` under `files` for the [operational review](README.md#history-profile-and-signed-operational-evidence). Copy the matching binaries, archives and `sbom.json` to that separate review directory. Supply the actual measurements, rebuild and rollback logs and grants. Require the independent Ed25519 reviewer signature and the trusted `sandboxd -verify-evidence` check. Neither signature confers the other's authority.
- Before upgrade, rehearse on an isolated copy. Record the previous verified packet, image, configuration, schema, database recovery point and backup generation. Drain writes and jobs, fence other writers and take a consistent [protected backup](README.md#back-up-and-rehearse-a-restore). Keep recovery keys separate. Verify readback and restoration before changing versions. Restrict access until old and new clients, receipts, revocations, file hashes, snapshots and sample tasks pass.
- On failure isolate the candidate and preserve newer writes and audit evidence. Restore the matching old binaries, configuration, image and verified generation into fresh paths. Reconcile post-checkpoint writes, uncertain operations and all subsequent revocations before reopening. If authorization history is incomplete, invalidate previous devices and reauthorize explicitly. Never run two writers or open an unknown schema with an older binary. Follow the [rollback procedure](README.md#upgrade-and-roll-back). Stop promotion whenever provenance, rights, recovery or rollback remains unresolved.
