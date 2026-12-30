<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Offline JavaScript rebuilds

The normal Go build uses the verified static files in `internal/web/ui`. A prebuilt installation and a Go rebuild from the corresponding source archive need no Node runtime, package manager or JavaScript registry. Distribute the developer kit separately to rebuild the browser, control plane, SDK, contracts and examples. Keep it outside the source tree and the daemon's embedded files.

## Prepare a kit

Use a trusted, clean release checkout on each supported build platform. Use a redistributable, self-contained Node 24 distribution with its matching `LICENSE`, Bash, curl, tar, gzip and either sha256sum or shasum. If the license is outside the distribution root, set `NODE_LICENSE` to its file. The kit records the exact Node version, operating system, architecture, Linux libc version when applicable, and SHA-256 digests. A binary linked against additional local libraries needs those libraries on the offline host. Use the same target environment to produce and verify the kit.

Run the following from the source root on the connected build machine. Use new output names in an existing directory outside the source tree.

```sh
bash scripts/offline-web.sh pack ../sandbox-web.tar.gz
bash scripts/offline-web.sh verify ../sandbox-web.tar.gz ../rebuilt
```

Packing obtains pnpm 10.28.1 from the public npm registry and verifies its pinned SHA-256 before unpacking. It uses a private home and store, the frozen pnpm lock and a clean configuration without project or user registry credentials. Installation disables lifecycle scripts and pnpm hooks. The entire workspace builds with concurrency two. Only the platform-selected package content and indexes from this installation enter the kit. The packer checks the store against installed package identities, lockfile integrity entries and individual content hashes. It excludes project records, user caches, the checkout and installed `node_modules` trees.

Ship the matching source archive, platform kit and `.sha256` file together through an authenticated release channel. Authenticate the expected digest before running the bundled executables. A checksum supplied by an untrusted party cannot establish provenance. Retain the license files and record the kit size, build platform, build time, source revision and digest in the release inventory.

## Rebuild without registry access

Unpack the matching Sandbox source in a new directory. Disconnect external networking for the acceptance run. Use Bash and the standard archive and checksum tools. Neither a pre-existing Node installation nor an initialized package cache is required.

```sh
bash scripts/offline-web.sh verify ../sandbox-web.tar.gz ../offline-result
```

Verification checks the outer checksum and pinned pnpm archive, stages the source in a fresh private directory, and compares all declared inputs and payload files to `manifest.json`. The included Node binary runs the pinned manager with `--offline --frozen-lockfile --verify-store-integrity`. Corepack downloads are disabled. The install uses an isolated store and an unreachable registry. A missing package, unsupported platform, stale notice, extra file or mismatched digest fails the check.

The build runs all workspace build scripts. Source-only workspace libraries compile through their consumers. Verification compares each emitted file with `outputs.json` and, when present, the source archive's `internal/web/ui` with the rebuilt asset tree, including the Vite manifest, CSS, dynamically loaded chunks, boot script and `leaf.svg`. The optional new output directory receives the verified browser files, package `dist` trees and inventory files. Omit that argument for verification with automatic scratch cleanup. Existing sources and installed dependencies remain untouched.

On a mismatch, keep the previous known-good release and identify the differing input or output. Supply the matching source and platform kit or generate and independently verify a fresh pair. Never enable an online fallback or relax the frozen lock during verification. The subsequent Go rebuild and binary comparison remain separate release checks.

## Refresh a kit without downloading dependencies

A maintainer who has changed application code can reuse a trusted kit for the same build platform. Obtain the old kit's expected SHA-256 through an authenticated channel. Regenerate the embedded UI first if it changed. Run from the updated source root.

```sh
bash scripts/offline-web.sh repack ../previous.tar.gz "$EXPECTED_SHA256" ../next.tar.gz
bash scripts/offline-web.sh verify ../next.tar.gz ../next-build
```

The command checks the copied archive against the supplied digest before extraction. It checks the kit inventory, platform, runtime, workspace configuration, package manifests and lockfile. It stages the current source, runs a frozen offline install, checks notices and store integrity, rebuilds the workspace and regenerates the SBOM and input and output inventories. An asset mismatch, changed dependency or missing blob stops the build. Create a fresh kit with `pack` when changing dependencies. Keep the old kit and corresponding source for rollback. A rebuilt kit requires its own verification and release approval.

## Run a portable team service

Use the matching platform kit and the exact corresponding source exported by the standalone build. Verify the release identity, signatures and checksums independently before extracting or executing either input. The builder checks for matching build inputs and browser output. A matching checksum alone cannot authenticate a release.

```sh
./scripts/offline-web.sh control ../sandbox-web.tar.gz ../team ../source.tar.gz
cd ../team
./control migrate
./control serve
```

Set the [control-plane environment](../apps/control-plane/README.md#run) before the two service commands. Back up an existing database first and use a separate migration identity. The launcher binds the included Workbench and source download to this service revision. It passes configuration through the caller's environment. Keep credentials and database files outside the installation. The operator entry point is `./node apps/control-plane/dist/operator.js`.

The output is a fresh, platform-specific directory with Node, the compiled control plane, migrations, the scheduler, production dependencies for those two workspaces, the UI, source, licenses and the kit inventory. The kit SBOM covers the full build environment. Preserve relative symlinks when moving the directory. After copying, verify the target digest, start on loopback with an isolated database, check `/healthz`, load the team page, and compare the anonymous source download with the input. PostgreSQL, TLS termination, an identity provider and execution nodes are provisioned separately. Keep the previous directory and a matched database backup for rollback.

Use the [team release procedure](provenance.md#node-and-team-releases) to package this output for transfer. The packet binds the deployment tree and the offline kit to the same source digest and platform.

## Notices and SBOM

Use the pinned pnpm isolated linker and a clean frozen install in a development checkout before refreshing the inventory.

```sh
node scripts/third-party.mjs --write
node scripts/third-party.mjs --check
node scripts/third-party.mjs --sbom ../sandbox-web.cdx.json
```

The two checked-in files are [the inventory](../THIRD_PARTY_NOTICES.md) and [permission and copyright texts](../LICENSES/web-notices.txt). Review their diff on dependency changes. The generator follows resolved workspace dependencies, runtime peers and platform-available optional packages, retaining the full declared production graph even where tree shaking removes code. Type declarations and the optional TypeScript peer used by i18next for typing stay in the development inventory.

The kit includes the following materials.

| File | Contents |
| --- | --- |
| `sbom.cdx.json` | CycloneDX 1.6 inventory of resolved registry packages with versions, licenses, package URLs and lockfile SHA-512 values, plus Node, pnpm and the original SVG. Runtime packages use `required` scope. Build and test tools use `excluded` scope relative to the shipped application. |
| `web-notices.txt` | Full runtime license and attribution texts, including licenses published in package READMEs. Vite contributes a browser helper as well as build tools. |
| `tool-notices.txt` | Build, test and native tool licenses including Vite's bundled notices. Architecture packages without separate texts use the corresponding tool's matching license. The stackback package declares MIT in its manifest and omits a separate license file. |
| `node-LICENSE` and `pnpm-LICENSE` | Distribution licenses. The pinned pnpm archive also retains the notices it ships with its bundled dependencies. |
| `manifest.json` and `outputs.json` | Relative names and SHA-256 values for build inputs, kit payloads and emitted files. |

The [Vite plugin](../apps/web/vite.config.ts) adapts the MIT-licensed @xterm/xterm 6.0.0 at build time for the page nonce and CSSOM. Keep the upstream package intact and review the transformation on every version change. The [leaf icon](../apps/web/public/leaf.svg) is first-party AGPL-3.0-only artwork. Review any replacement's provenance before regenerating notices.

