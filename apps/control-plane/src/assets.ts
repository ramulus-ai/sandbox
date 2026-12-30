// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes } from "node:crypto"
import { readFile, realpath, stat } from "node:fs/promises"
import { basename, dirname, join, sep } from "node:path"
import { serveStatic } from "@hono/node-server/serve-static"
import type { Hono } from "hono"
import { Problem } from "./common.ts"

export interface Assets {
  uiDir?: string
  sourceArchive?: string
}

export function contentPolicy(nonce?: string) {
  const styles = nonce ? `'self' 'nonce-${nonce}'` : "'self'"
  return `default-src 'self'; script-src 'self'; style-src ${styles}; connect-src 'self'; img-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
}

export async function mountAssets(app: Hono, assets: Assets) {
  if (assets.sourceArchive) {
    const archive = await realpath(assets.sourceArchive)
    const info = await stat(archive)
    if (!info.isFile() || !info.size) throw new Error("Missing source archive")
    app.get(
      "/source.tar.gz",
      serveStatic({
        root: dirname(archive),
        path: basename(archive),
        onFound: (_, c) => {
          c.header("Content-Type", "application/gzip")
          c.header("Content-Disposition", 'attachment; filename="source.tar.gz"')
        },
      }),
    )
  }
  if (!assets.uiDir) return
  const root = await realpath(assets.uiDir)
  const index = await readFile(join(root, "index.html"), "utf8")
  const template = index
    .replace('<a href="/classic">Classic console</a> · ', "")
    .replace(/<meta\b[^>]*>/gi, (meta) =>
      /\bname=["']sandbox-mode["']/.test(meta)
        ? meta.replace(/content=["']standalone["']/, 'content="team"')
        : meta,
    )
  if (
    !template.includes("SANDBOX_STYLE_NONCE") ||
    !template.includes('name="sandbox-mode" content="team"')
  )
    throw new Error("Incompatible Workbench HTML")
  app.get("/", (c) => {
    const nonce = randomBytes(24).toString("base64")
    c.header("Content-Security-Policy", contentPolicy(nonce))
    return c.html(template.replaceAll("SANDBOX_STYLE_NONCE", nonce))
  })
  const prefix = "/static/ui/"
  app.get(
    "/static/ui/*",
    async (c, next) => {
      const relative = c.req.path.slice(prefix.length)
      if (
        !/^(?:boot\.js|leaf\.svg|assets\/(?:[\w-]+\/)*[\w-][\w.-]*\.(?:js|mjs|css|svg|png|webp|woff2?|ico|ttf|avif|wasm))$/.test(
          relative,
        )
      ) {
        throw new Problem(404, "not_found")
      }
      const file = await realpath(join(root, relative)).catch(() => null)
      if (
        !file?.startsWith(root + sep) ||
        file !== join(root, relative) ||
        !(await stat(file)).isFile()
      ) {
        throw new Problem(404, "not_found")
      }
      await next()
    },
    serveStatic({ root, rewriteRequestPath: (path) => path.slice(prefix.length) }),
  )
}
