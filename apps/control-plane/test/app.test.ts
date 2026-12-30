// SPDX-License-Identifier: AGPL-3.0-only

import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Pool } from "pg"
import { describe, expect, it } from "vitest"
import { cookie, projectContext, sessionCookie } from "../src/access.ts"
import { jsonBody, precondition, secret } from "../src/common.ts"
import { createApp, projectReaders } from "../src/index.ts"
import { monitorPoolShutdown } from "./recovery-postgres.ts"

const origin = "https://control.example"
const options = {
  origin,
  pool: new Pool(),
  queue: () => {
    throw new Error("unexpected queue access")
  },
}

describe("public surface", () => {
  it("keeps discovery public, omits private configuration, and refuses a foreign Host", async () => {
    const app = await createApp({
      ...options,
      identity: {
        issuer: "https://issuer.example",
        name: "Company",
        configuration: async () => {
          throw new Error("unavailable")
        },
      },
    })
    const result = await app.request(`${origin}/auth/session`)
    expect(await result.json()).toEqual({
      authenticated: false,
      providers: [{ type: "oidc", name: "Company" }],
    })
    expect(result.headers.get("cache-control")).toBe("no-store")
    expect((await app.request("https://foreign.example/healthz")).status).toBe(400)
    expect((await app.request(`${origin}/auth/oidc/start`)).status).toBe(503)
    expect((await app.request(`${origin}/source.tar.gz`)).status).toBe(404)
    await expect(createApp({ ...options, origin: "http://control.example" })).rejects.toThrow()
  })

  it("serves only the team shell, named assets and configured source archive", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sandbox-control-"))
    try {
      const root = join(directory, "ui")
      await mkdir(join(root, "assets"), { recursive: true })
      const archive = join(directory, "release.tar.gz")
      await writeFile(archive, "archive bytes")
      await writeFile(
        join(root, "index.html"),
        '<meta name="sandbox-mode" content="standalone"><meta name="style-nonce" content="SANDBOX_STYLE_NONCE"><a href="/classic">Classic console</a> · <a href="/source.tar.gz">Source</a>',
      )
      await writeFile(join(root, "boot.js"), "export {}")
      await writeFile(join(root, "assets", "shell.css"), ":root {}")
      await symlink(archive, join(root, "assets", "private.js"))
      const app = await createApp({ ...options, uiDir: root, sourceArchive: archive })
      const get = (path: string) => app.request(origin + path)
      const html = await get("/")
      const body = await html.text()
      expect(body).toContain('name="sandbox-mode" content="team"')
      expect(body).not.toContain("/classic")
      expect(body).toContain("/source.tar.gz")
      const nonce = html.headers.get("content-security-policy")?.match(/'nonce-([^']+)'/)?.[1]
      expect(nonce).toBeTruthy()
      expect(body).toContain(`content="${nonce}"`)
      expect(await (await get("/")).text()).not.toBe(body)
      expect(await (await get("/static/ui/boot.js")).text()).toBe("export {}")
      expect(await (await get("/static/ui/assets/shell.css")).text()).toBe(":root {}")
      expect(await (await get("/source.tar.gz")).text()).toBe("archive bytes")
      for (const path of [
        "/static/ui/index.html",
        "/static/ui/assets/private.js",
        "/static/ui/assets/%2fprivate.js",
        "/static/ui/assets",
        "/index.html",
      ]) {
        expect((await get(path)).status).toBe(404)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("requires a session project and an unambiguous credential", () => {
    const actor = {
      kind: "user" as const,
      actorId: "user",
      groups: [],
      credentialId: "c",
      issuer: "i",
      subject: "s",
      expiresAt: new Date(),
      csrf: "",
      recent: true,
    }
    expect(() => projectContext(new Request(origin), actor)).toThrow("project_required")
    expect(() =>
      projectContext(new Request(origin, { headers: { "X-Sandbox-Project": "a" } }), actor, "b"),
    ).toThrow("project_mismatch")
    const duplicate = `${sessionCookie}=1; ${sessionCookie}=2`
    expect(() => cookie(new Request(origin, { headers: { cookie: duplicate } }), sessionCookie)).toThrow(
      "ambiguous_identity",
    )
    expect(() => precondition(new Request(origin, { headers: { "If-Match": "*" } }))).toThrow(
      "invalid_revision",
    )
    expect(precondition(new Request(origin, { headers: { "If-Match": '"17"' } }))).toBe("17")
  })

  it("fails closed on untrusted reader mappings and oversized or malformed requests", async () => {
    const mapping = { projectId: "a", origin: "https://reader.example", token: secret() }
    expect(() => projectReaders([mapping, { ...mapping, projectId: "b" }], origin)).toThrow()
    expect(() => projectReaders([{ ...mapping, origin }], origin)).toThrow()
    expect(() => projectReaders([{ ...mapping, origin: "http://reader.example" }], origin)).toThrow()
    expect(projectReaders([mapping], origin).size).toBe(1)
    const post = (body: string) =>
      new Request(origin, { method: "POST", headers: { "Content-Type": "application/json" }, body })
    await expect(jsonBody(post("x".repeat(65537)))).rejects.toThrow("too_large")
    await expect(jsonBody(post("}{"))).rejects.toThrow("invalid_request")
  })
})

it("waits for every connected Postgres client after the idle list has emptied", async () => {
  const pool = new Pool()
  const close = monitorPoolShutdown(pool)
  const first = {},
    last = {}
  pool.emit("connect", first)
  pool.emit("connect", last)
  pool.emit("remove", first)
  let done = false
  const shutdown = close().then(() => {
    done = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(done).toBe(false)
  pool.emit("remove", last)
  await shutdown
  expect(done).toBe(true)
})
