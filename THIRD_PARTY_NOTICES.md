# Third-party materials

The Go executables include the Go runtime and standard library under the [Go license](LICENSES/Go-BSD-3-Clause.txt). Check compiler attribution for the toolchain used to distribute each build.

## Shipped JavaScript

This inventory covers the production dependency graph of the browser, control plane, SDK and examples, including transitive packages and optional language support. It includes the Vite runtime helper injected into browser output. Some dependencies are removed by tree shaking. Retain the [full notices and permission texts](LICENSES/web-notices.txt) with distributions.

The MIT-licensed @xterm/xterm 6.0.0 is adapted at build time in [the Vite configuration](apps/web/vite.config.ts). The transformation binds style elements to the page CSP nonce and applies cell decorations through CSSOM. The upstream package in the offline kit is unchanged. [leaf.svg](apps/web/public/leaf.svg) is a first-party Sandbox asset under AGPL-3.0-only.

| Package | Version | License | Used by |
| --- | --- | --- | --- |
| @codemirror/autocomplete | 6.20.4 | MIT | browser |
| @codemirror/commands | 6.11.2 | MIT | browser |
| @codemirror/lang-angular | 0.1.4 | MIT | browser |
| @codemirror/lang-cpp | 6.0.3 | MIT | browser |
| @codemirror/lang-css | 6.3.1 | MIT | browser |
| @codemirror/lang-go | 6.0.1 | MIT | browser |
| @codemirror/lang-html | 6.4.12 | MIT | browser |
| @codemirror/lang-java | 6.0.3 | MIT | browser |
| @codemirror/lang-javascript | 6.2.5 | MIT | browser |
| @codemirror/lang-jinja | 6.0.1 | MIT | browser |
| @codemirror/lang-json | 6.0.2 | MIT | browser |
| @codemirror/lang-less | 6.0.2 | MIT | browser |
| @codemirror/lang-liquid | 6.3.4 | MIT | browser |
| @codemirror/lang-markdown | 6.5.3 | MIT | browser |
| @codemirror/lang-php | 6.0.2 | MIT | browser |
| @codemirror/lang-python | 6.2.1 | MIT | browser |
| @codemirror/lang-rust | 6.0.2 | MIT | browser |
| @codemirror/lang-sass | 6.0.2 | MIT | browser |
| @codemirror/lang-sql | 6.10.0 | MIT | browser |
| @codemirror/lang-vue | 0.1.3 | MIT | browser |
| @codemirror/lang-wast | 6.0.2 | MIT | browser |
| @codemirror/lang-xml | 6.1.0 | MIT | browser |
| @codemirror/lang-yaml | 6.1.4 | MIT | browser |
| @codemirror/language-data | 6.5.2 | MIT | browser |
| @codemirror/language | 6.13.1 | MIT | browser |
| @codemirror/legacy-modes | 6.5.5 | MIT | browser |
| @codemirror/lint | 6.9.8 | MIT | browser |
| @codemirror/search | 6.7.3 | MIT | browser |
| @codemirror/state | 6.7.6 | MIT | browser |
| @codemirror/streamparser | 6.0.0 | MIT | browser |
| @codemirror/view | 6.44.3 | MIT | browser |
| @formatjs/fast-memoize | 3.1.8 | MIT | browser |
| @formatjs/icu-messageformat-parser | 3.5.23 | MIT | browser |
| @formatjs/icu-skeleton-parser | 2.1.13 | MIT | browser |
| @hono/node-server | 2.1.11 | MIT | control-plane |
| @lezer/common | 1.5.7 | MIT | browser |
| @lezer/cpp | 1.1.6 | MIT | browser |
| @lezer/css | 1.3.9 | MIT | browser |
| @lezer/go | 1.0.3 | MIT | browser |
| @lezer/highlight | 1.2.5 | MIT | browser |
| @lezer/html | 1.3.14 | MIT | browser |
| @lezer/java | 1.2.4 | MIT | browser |
| @lezer/javascript | 1.5.8 | MIT | browser |
| @lezer/json | 1.0.3 | MIT | browser |
| @lezer/lr | 1.4.14 | MIT | browser |
| @lezer/markdown | 1.8.3 | MIT | browser |
| @lezer/php | 1.0.6 | MIT | browser |
| @lezer/python | 1.1.22 | MIT | browser |
| @lezer/rust | 1.0.3 | MIT | browser |
| @lezer/sass | 1.1.0 | MIT | browser |
| @lezer/xml | 1.0.7 | MIT | browser |
| @lezer/yaml | 1.1.0 | MIT | browser |
| @marijn/find-cluster-break | 1.0.4 | MIT | browser |
| @tanstack/react-virtual | 3.14.34 | MIT | browser |
| @tanstack/virtual-core | 3.20.0 | MIT | browser |
| @xterm/addon-fit | 0.11.0 | MIT | browser |
| @xterm/addon-search | 0.16.0 | MIT | browser |
| @xterm/addon-unicode11 | 0.9.0 | MIT | browser |
| @xterm/xterm | 6.0.0 | MIT | browser |
| crelt | 1.0.7 | MIT | browser |
| hono | 4.13.16 | MIT | control-plane |
| i18next-icu | 2.7.1 | MIT | browser |
| i18next | 27.2.12 | MIT | browser |
| intl-messageformat | 12.2.1 | BSD-3-Clause | browser |
| jose | 6.3.1 | MIT | control-plane |
| oauth4webapi | 3.8.9 | MIT | control-plane |
| openid-client | 6.9.1 | MIT | control-plane |
| pg-cloudflare | 1.4.1 | MIT | control-plane |
| pg-connection-string | 2.14.1 | MIT | control-plane |
| pg-int8 | 1.0.1 | ISC | control-plane |
| pg-pool | 3.14.0 | MIT | control-plane |
| pg-protocol | 1.16.1 | MIT | control-plane |
| pg-types | 2.2.0 | MIT | control-plane |
| pg | 8.23.1 | MIT | control-plane |
| pgpass | 1.0.5 | MIT | control-plane |
| postgres-array | 2.0.0 | MIT | control-plane |
| postgres-bytea | 1.0.1 | MIT | control-plane |
| postgres-date | 1.0.7 | MIT | control-plane |
| postgres-interval | 1.2.0 | MIT | control-plane |
| react-dom | 19.3.1 | MIT | browser |
| react | 19.3.1 | MIT | browser |
| scheduler | 0.28.0 | MIT | browser |
| split2 | 4.2.0 | ISC | control-plane |
| style-mod | 4.1.5 | MIT | browser |
| vite | 7.3.8 | MIT | browser helper |
| w3c-keyname | 2.2.8 | MIT | browser |
| xtend | 4.0.2 | MIT | control-plane |
| zod | 4.6.7 | MIT | SDK and examples, browser, control-plane |
| zustand | 5.1.0 | MIT | browser |

## Development and operator dependencies

The [offline developer kit](deploy/offline-web.md) carries its own platform-specific CycloneDX SBOM and separate build and test notices, including Node.js, pnpm, TypeScript, Vite and native tools. The pinned package graph comes from pnpm-lock.yaml. Regenerate this inventory with node scripts/third-party.mjs --write after a frozen installation.

Docker CLI, Docker Engine, Linux, the browser, systemd, Bash and container images are supplied separately by the operator. Their respective licenses apply. Record image digests and review package notices before redistributing any image.

The full [GNU AGPL version 3](LICENSES/AGPL-3.0-only.txt) and [Apache License version 2.0](LICENSES/Apache-2.0.txt) texts are included for their respective modules.
