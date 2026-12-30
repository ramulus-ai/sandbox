<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Browser entry point

This package mounts the [Workbench](../../packages/workbench-ui/README.md) once, passing its origin, native fetch and selected [locale](../../packages/i18n/README.md). Standalone and [team](../control-plane/README.md) servers select the mode in the HTML response. Server authorization applies to every resource, regardless of client mode.

## Develop

From the root use Node 24.22.2 and pnpm 10.28.1.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm check
pnpm lint
pnpm test
pnpm assets
node scripts/third-party.mjs --check
node examples/typescript/check-consumer.mjs
```

For local standalone iteration start a private test daemon on the default loopback address and run `pnpm --filter @sandbox/web dev`. The Vite proxy forwards v1 and source requests. Use the packaged server to test same-origin authentication, static paths, production CSP and browser caching. Never expose the development server to untrusted networks. A control plane needs a separate origin and the documented server settings.

## Build and upgrade

Run `pnpm web` to refresh the embedded distribution in `internal/web/ui`. Review additions and deletions together. Run `pnpm assets` before packaging. The local manifest in `.vite` feeds size and import checks. It stays out of the distribution. The Go build consumes the generated files directly. See [offline rebuilds](../../deploy/offline-web.md) for a dependency kit and [provenance](../../deploy/provenance.md) for verification.

Preserve the old hashed assets until the old team deployment has drained. Switch the HTML, API and corresponding source as a unit. The management page requires a fresh style nonce per response. The Vite adapter checks the pinned xterm source before rewriting style creation. Review any change to that dependency against the production policy. Never loosen the policy to make a build pass.

A missing lazy chunk presents a local error. Save or copy drafts and resolve unknown operations before reloading. Standalone users can reopen `/classic` on the same server for v1 operations. The two views do not transfer drafts. A team installation has no classic management surface. For a server or state downgrade follow the [rollback procedure](../../deploy/README.md#upgrade-and-roll-back).
