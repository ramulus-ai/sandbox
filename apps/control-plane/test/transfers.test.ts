// SPDX-License-Identifier: AGPL-3.0-only

import { spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { SchedulerTx } from "@sandbox/control"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { secret } from "../src/common.ts"
import { createApp, migrate, provision, transaction } from "../src/index.ts"
import { fixtureProvider, issuer, login, origin } from "./identity.ts"

const binary = process.env.SANDBOXD_TEST_BIN
const url = process.env.SANDBOX_TEST_DATABASE_URL
const base = "/v2/projects/alpha"
type App = Awaited<ReturnType<typeof createApp>>
type Login = Awaited<ReturnType<typeof login>>
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

// Keep assertion failures free of headers, request bodies and private files.
async function json<T>(response: Response, status = 200) {
  if (response.status !== status) {
    const error = (await response.json()) as { error?: { code?: string } }
    throw new Error(`Expected ${status}, got ${response.status} ${error.error?.code ?? ""}`)
  }
  return (await response.json()) as T
}

async function daemon(sandboxd: string, root: string, keyFile: string) {
  const data = join(root, randomUUID())
  const child = spawn(sandboxd, ["-data", data, "-listen", "127.0.0.1:0", "-key-file", keyFile], {
    env: { HOME: root, PATH: "", TMPDIR: root },
    stdio: ["ignore", "ignore", "pipe"],
  })
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const stop = async () => {
    child.kill("SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), 2500)
    await closed
    clearTimeout(timer)
  }
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("test daemon unavailable"))
      child.once("error", fail)
      child.once("exit", fail)
      AbortSignal.timeout(10000).addEventListener("abort", fail, { once: true })
      createInterface({ input: child.stderr }).on("line", (line) => {
        const match = /\bOpen (http:\/\/127\.0\.0\.1:\d+)\b/.exec(line)
        if (match?.[1]) resolve(match[1])
      })
    })
    const tokenFile = join(data, "admin.token")
    const token = (await readFile(tokenFile, "utf8")).trim()
    const request = async (path: string, method = "GET", body?: string | Uint8Array<ArrayBuffer>) => {
      const res = await fetch(`${endpoint}/v1/${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: endpoint,
          "Idempotency-Key": randomUUID(),
          "Content-Type": typeof body === "string" ? "application/json" : "application/octet-stream",
        },
        ...(body === undefined ? {} : { body }),
      })
      if (!res.ok) throw new Error(`Go fixture HTTP ${res.status}`)
      return res
    }
    return { request, stop, tokenFile, reader: { origin: endpoint, token } }
  } catch (error) {
    await stop()
    throw error
  }
}

function asUser(app: App, login: Login) {
  return {
    get: (path: string, extra: Record<string, string> = {}) =>
      app.request(origin + path, { headers: { ...login, ...extra } }),
    post: (
      path: string,
      body: object = {},
      key: string = randomUUID(),
      extra: Record<string, string> = {},
    ) =>
      app.request(origin + path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          ...login,
          "Content-Type": "application/json",
          "Idempotency-Key": key,
          ...extra,
        },
      }),
    put: (
      path: string,
      body: Uint8Array<ArrayBuffer>,
      key: string = randomUUID(),
      extra: Record<string, string> = {},
    ) =>
      app.request(origin + path, {
        method: "PUT",
        body,
        headers: {
          ...login,
          "Content-Type": "application/octet-stream",
          "Idempotency-Key": key,
          ...extra,
        },
      }),
  }
}
type Client = ReturnType<typeof asUser>
type Daemon = Awaited<ReturnType<typeof daemon>>
interface Backup {
  backupId: string
  operationId: string
  volumeId: string
  source: string
  sha256: string
  size: number
  verified: true
  cutover: false
}

describe.skipIf(!url || !binary)("team recovery vault with PostgreSQL and standalone Go", () => {
  const schema = `t42_${randomUUID().replaceAll("-", "")}`
  const data = Buffer.from("synthetic note — recovery test\n")
  let admin: Pool
  let pool: Pool
  let root: string
  let source: Daemon
  let target: Daemon
  let owner: Client
  let user: Client
  let app: App
  let grantId: string
  let session: Login
  let volume: string
  let path: string
  let archive: Buffer<ArrayBuffer>
  let uploaded: Backup
  let captured: Backup
  let vault: string
  let scratch: string
  let configFile: string
  const provider = fixtureProvider()
  const makeApp = (transfersFile: string) =>
    createApp({
      pool,
      origin,
      transfersFile,
      identity: provider.identity,
      queue: (db) => new SchedulerTx(db),
      readers: new Map([["alpha", source.reader]]),
    })

  beforeAll(async () => {
    if (!url || !binary || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname))
      throw new Error("Set a loopback database and a local test daemon")
    admin = new Pool({ connectionString: url, max: 1 })
    await admin.query(`CREATE SCHEMA ${schema}`)
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 5 })
    await migrate(pool)
    await migrate(pool)
    for (const projectId of ["alpha", "bravo"]) {
      await transaction(pool, (db) =>
        provision(db, new SchedulerTx(db), {
          projectId,
          organizationId: `org_${projectId}`,
          issuer,
          ownerSubject: "owner",
          projectName: "Team",
          organizationName: "Studio",
        }),
      )
    }
    root = await mkdtemp(join(tmpdir(), "team-transfer-"))
    vault = join(root, "vault")
    scratch = join(root, "scratch")
    await mkdir(vault, { mode: 0o700 })
    await mkdir(scratch, { mode: 0o700 })
    const keyFile = join(root, "recovery.key")
    await writeFile(keyFile, secret(), { mode: 0o600 })
    source = await daemon(binary, root, keyFile)
    target = await daemon(binary, root, keyFile)
    configFile = join(root, "config.json")
    await writeFile(
      configFile,
      JSON.stringify({
        sandboxd: binary,
        projects: [
          {
            projectId: "alpha",
            vault,
            scratch,
            keyFile,
            target: { id: "dr", origin: target.reader.origin, tokenFile: target.tokenFile },
          },
        ],
      }),
      { mode: 0o600 },
    )
    volume = (
      await json<{ id: string }>(
        await source.request("volumes", "POST", JSON.stringify({ name: "note" })),
        201,
      )
    ).id
    await source.request(`volumes/${volume}/file?path=src%2Fnote.txt`, "PUT", data)
    await source.request(`volumes/${volume}/file?path=stream.bin`, "PUT", randomBytes(300000))
    archive = Buffer.from(await (await source.request(`volumes/${volume}/export`)).arrayBuffer())
    path = `${base}/transfers/${volume}`
    app = await makeApp(configFile)
    owner = asUser(app, await login(app, provider))
    grantId = (
      await json<{ id: string }>(
        await owner.post(`${base}/members`, {
          kind: "user",
          subject: "recovery",
          role: "data-admin",
          volumeIds: [volume],
        }),
        201,
      )
    ).id
    session = await login(app, provider, { sub: "recovery" })
    user = asUser(app, session)
  }, 30000)

  afterAll(async () => {
    await source?.stop()
    await target?.stop()
    if (root) await rm(root, { recursive: true, force: true })
    await pool?.end()
    if (admin) {
      try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      } finally {
        await admin.end()
      }
    }
  })

  it("requires an assigned human, a recent login, CSRF and matching project", async () => {
    expect((await app.request(origin + path)).status).toBe(401)
    expect((await owner.get(path)).status).toBe(403)
    expect((await owner.put(path, archive)).status).toBe(403)
    expect((await user.get(`${base}/transfers/unassigned`)).status).toBe(403)
    expect((await user.get(path.replace("alpha", "bravo"))).status).toBe(404)
    expect((await user.put(path, archive, randomUUID(), { "X-Sandbox-Project": "bravo" })).status).toBe(
      400,
    )
    expect((await user.put(path, archive, randomUUID(), { "X-CSRF-Token": "wrong" })).status).toBe(403)
    const stale = asUser(
      app,
      await login(app, provider, { sub: "recovery", auth_time: Math.floor(Date.now() / 1000) - 360 }),
    )
    expect((await stale.get(path)).status).toBe(403)
    expect((await stale.post(`${path}/capture`)).status).toBe(403)
    const service = await json<{ token: string }>(
      await owner.post(`${base}/service-accounts`, {
        name: "limited",
        ttlSeconds: 600,
        permissions: ["runs:read"],
        volumeIds: [volume],
      }),
      201,
    )
    const machine = await app.request(origin + path, {
      headers: { Authorization: `Bearer ${service.token}` },
    })
    expect(machine.status).toBe(403)
    expect((await user.put(path, Buffer.alloc(16777217))).status).toBe(413)
    const info = await json<object>(await user.get(path))
    expect(info).toMatchObject({
      items: [],
      maxBytes: 16777216,
      targetId: "dr",
      cutover: false,
      canCapture: true,
    })
    expect((await user.post(`${path}/capture`, { url: source.reader.origin })).status).toBe(400)
    expect((await user.put(`${path}?project=bravo`, archive)).status).toBe(400)
    expect((await user.put(path, archive, randomUUID(), { "Content-Type": "text/plain" })).status).toBe(
      415,
    )
    expect((await user.put(path, archive, randomUUID(), { "Content-Length": "16777217" })).status).toBe(
      413,
    )
  })

  it("requires authenticated Go import including the final record and EOF", async () => {
    const damaged = Buffer.from(archive)
    damaged[damaged.length - 1] = 1 ^ (damaged.at(-1) ?? 0)
    for (const bad of [
      Buffer.from("invalid"),
      damaged,
      archive.subarray(0, -1),
      Buffer.concat([archive, Buffer.of(1)]),
    ]) {
      expect((await user.put(path, bad)).status).toBe(422)
    }
    expect(await readdir(vault)).toEqual([])
    expect(await readdir(scratch)).toEqual([])
  }, 30000)

  it("stores only immutable verified ciphertext with recoverable scoped receipts", async () => {
    const key = randomUUID()
    uploaded = await json<Backup>(await user.put(path, archive, key), 201)
    expect(uploaded).toMatchObject({
      volumeId: volume,
      source: "upload",
      format: "RSVOL001",
      size: archive.length,
      sha256: sha256(archive),
      verified: true,
      cutover: false,
    })
    const replay = await user.put(path, archive, key)
    expect(replay.headers.get("idempotency-replayed")).toBe("true")
    expect(await json(replay, 201)).toEqual(uploaded)
    expect((await user.put(path, archive.subarray(0, -1), key)).status).toBe(409)
    const receipt = await json<object>(await user.get(`${base}/operations/by-key/${key}`))
    expect(receipt).toMatchObject({
      id: uploaded.operationId,
      state: "succeeded",
      resourceId: uploaded.backupId,
    })
    const file = join(vault, `${uploaded.backupId}.rsvol`)
    expect((await stat(file)).mode & 0o777).toBe(0o400)
    expect((await readFile(file)).equals(archive)).toBe(true)
    expect(archive.includes(data)).toBe(false)
    expect(await readdir(scratch)).toEqual([])
    expect(await readdir(vault)).toHaveLength(1)
    await expect(pool.query("DELETE FROM cp_transfer_backups")).rejects.toThrow("append only")
  }, 15000)

  it("captures the configured source and exports to a fresh Go import after restart", async () => {
    const current = Buffer.from("captured after edit\n")
    await source.request(`volumes/${volume}/file?path=src%2Fnote.txt`, "PUT", current)
    const captureKey = randomUUID()
    captured = await json<Backup>(await user.post(`${path}/capture`, {}, captureKey), 201)
    expect(captured.source).toBe("capture")
    expect(captured.sha256).not.toBe(uploaded.sha256)
    const restarted = asUser(await makeApp(configFile), session)
    expect(await json(await restarted.post(`${path}/capture`, {}, captureKey), 201)).toEqual(captured)
    const first = await json<{ items: Backup[]; nextCursor: string }>(
      await restarted.get(`${path}?limit=1`),
    )
    expect(first.items.map((b) => b.backupId)).toEqual([captured.backupId])
    const second = await json<{ items: Backup[] }>(
      await restarted.get(`${path}?limit=1&cursor=${first.nextCursor}`),
    )
    expect(second.items.map((b) => b.backupId)).toEqual([uploaded.backupId])
    const output = `${path}/${captured.backupId}/export`
    const key = randomUUID()
    const encrypted = await restarted.post(output, {}, key)
    expect(encrypted.status).toBe(200)
    expect(encrypted.headers.get("x-sandbox-sha256")).toBe(captured.sha256)
    expect(encrypted.headers.get("content-type")).toBe("application/octet-stream")
    // Allow a live authorization recheck before consuming a multi-frame download.
    await delay(1300)
    const bytes = Buffer.from(await encrypted.arrayBuffer())
    expect(sha256(bytes)).toBe(captured.sha256)
    expect(bytes.includes(current)).toBe(false)
    const replay = await restarted.post(output, {}, key)
    expect(replay.headers.get("x-operation-id")).toBe(encrypted.headers.get("x-operation-id"))
    expect(Buffer.from(await replay.arrayBuffer()).equals(bytes)).toBe(true)
    const imported = await json<{ id: string; state: string }>(
      await target.request("volumes/import?name=offline-recovery", "POST", bytes),
      201,
    )
    expect(imported.state).toBe("stopped")
    expect(await (await target.request(`volumes/${imported.id}/file?path=src%2Fnote.txt`)).text()).toBe(
      current.toString(),
    )
    expect((await user.post(`${path}/${uploaded.backupId}/cutover`)).status).toBe(409)
  }, 20000)

  it("requires explicit destination and digest, and resolves a lost target reply exactly once", async () => {
    const route = `${path}/${uploaded.backupId}/restore`
    const intent = { name: "recovered", targetId: "dr", sha256: uploaded.sha256 }
    expect((await user.post(route, { ...intent, url: source.reader.origin })).status).toBe(400)
    expect((await user.post(route, { ...intent, projectId: "bravo" })).status).toBe(400)
    expect((await user.post(route, { ...intent, targetId: "other" })).status).toBe(404)
    expect((await user.post(route, { ...intent, sha256: captured.sha256 })).status).toBe(412)
    const requestKey = randomUUID()
    const upstream = globalThis.fetch
    let lost = false
    const intercept = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await upstream(input, init)
      if (
        String(input).startsWith(`${target.reader.origin}/v1/volumes/import?`) &&
        response.status === 201
      ) {
        await response.arrayBuffer()
        lost = true
        throw new TypeError("simulated reply loss")
      }
      return response
    })
    try {
      const unknown = await user.post(route, intent, requestKey)
      expect(unknown.status).toBe(503)
      expect(await unknown.json()).toMatchObject({ error: { code: "unknown_outcome" } })
      expect(lost).toBe(true)
    } finally {
      intercept.mockRestore()
    }
    const lookup = `${base}/operations/by-key/${requestKey}`
    const pending = await json<{ id: string; state: string }>(await user.get(lookup))
    expect(pending.state).toBe("running")
    expect((await user.post(route, { ...intent, name: "changed" }, requestKey)).status).toBe(409)
    const next = asUser(await makeApp(configFile), session)
    const recovered = await json<{ restoredVolumeId: string; operationId: string }>(
      await next.post(route, intent, requestKey),
      201,
    )
    expect(recovered).toMatchObject({
      ...intent,
      operationId: pending.id,
      verified: true,
      cutover: false,
      backupId: uploaded.backupId,
    })
    expect(await json(await next.post(route, intent, requestKey), 201)).toEqual(recovered)
    expect(await json(await next.get(lookup))).toMatchObject({ id: pending.id, state: "succeeded" })
    const volumes = await json<{ items: { id: string; state: string; name: string }[] }>(
      await target.request("volumes"),
    )
    expect(volumes.items.filter((v) => v.name === "recovered")).toMatchObject([
      { id: recovered.restoredVolumeId, state: "stopped" },
    ])
    const renewed = asUser(app, await login(app, provider, { sub: "recovery" }))
    const repeat = await json<{ restoredVolumeId: string }>(
      await renewed.post(route, intent, requestKey),
      201,
    )
    expect(repeat.restoredVolumeId).toBe(recovered.restoredVolumeId)
    const file = await target.request(`volumes/${recovered.restoredVolumeId}/file?path=src%2Fnote.txt`)
    expect(Buffer.from(await file.arrayBuffer()).equals(data)).toBe(true)
    const audit = await pool.query("SELECT result FROM cp_audit WHERE operation_id=$1 ORDER BY seq", [
      pending.id,
    ])
    expect(audit.rows.map((row) => row.result)).toEqual(["accepted", "completed"])
    const persisted = await pool.query(`SELECT json_agg(r)::text AS content FROM (
      SELECT to_jsonb(a) FROM cp_audit a UNION ALL SELECT to_jsonb(c) FROM cp_receipts c
      UNION ALL SELECT to_jsonb(t) FROM cp_transfer_backups t UNION ALL SELECT to_jsonb(o) FROM cp_transfer_restores o) r`)
    const text = String(persisted.rows[0].content)
    const key = (await readFile(join(root, "recovery.key"), "utf8")).trim()
    for (const value of [
      source.reader.token,
      target.reader.token,
      key,
      requestKey,
      session.cookie.split("=")[1],
      session["X-CSRF-Token"],
      target.reader.origin,
      root,
      data.toString().trim(),
      archive.toString("base64"),
    ]) {
      expect(!!value && !text.includes(value)).toBe(true)
    }
  }, 20000)

  it("fails closed on cross-project reuse, missing configuration, and modified storage", async () => {
    const grant = { kind: "user", subject: "recovery", role: "data-admin", volumeIds: [volume, "other"] }
    await json(await owner.post("/v2/projects/bravo/members", grant), 201)
    const other = path.replace("alpha", "bravo")
    expect((await user.get(other)).status).toBe(503)
    const config = JSON.parse(await readFile(configFile, "utf8"))
    const second = join(root, "second")
    await writeFile(
      second,
      JSON.stringify({
        ...config,
        projects: [...config.projects, { ...config.projects[0], projectId: "bravo" }],
      }),
      { mode: 0o600 },
    )
    await expect(makeApp(second)).rejects.toThrow("Invalid private transfer configuration")
    const otherVault = join(root, "bravo")
    const otherScratch = join(root, "other-scratch")
    const otherKey = join(root, "other-key")
    await mkdir(otherVault, { mode: 0o700 })
    await mkdir(otherScratch, { mode: 0o700 })
    await writeFile(otherKey, secret(), { mode: 0o600 })
    await writeFile(
      second,
      JSON.stringify({
        ...config,
        projects: [
          ...config.projects,
          {
            projectId: "bravo",
            vault: otherVault,
            scratch: otherScratch,
            keyFile: otherKey,
          },
        ],
      }),
    )
    const independent = asUser(await makeApp(second), session)
    const wrongTarget = await daemon(binary ?? "", root, otherKey)
    try {
      const withWrongKey = join(root, "invalid-target")
      await writeFile(
        withWrongKey,
        JSON.stringify({
          ...config,
          projects: [
            {
              ...config.projects[0],
              target: {
                id: "isolated",
                origin: wrongTarget.reader.origin,
                tokenFile: wrongTarget.tokenFile,
              },
            },
          ],
        }),
        { mode: 0o600 },
      )
      const wrong = asUser(await makeApp(withWrongKey), session)
      const key = randomUUID()
      const restore = () =>
        wrong.post(
          `${path}/${uploaded.backupId}/restore`,
          {
            name: "unverified",
            sha256: uploaded.sha256,
            targetId: "isolated",
          },
          key,
        )
      expect((await restore()).status).toBe(422)
      expect((await restore()).status).toBe(422)
      expect(await json(await wrong.get(`${base}/operations/by-key/${key}`))).toMatchObject({
        state: "failed",
        error: "target_rejected",
      })
      expect(await json(await wrongTarget.request("volumes"))).toMatchObject({ items: [] })
    } finally {
      await wrongTarget.stop()
    }
    expect((await independent.put(other, archive)).status).toBe(422)
    expect((await independent.post(`${other}/${uploaded.backupId}/export`)).status).toBe(404)
    expect((await independent.post(`${other}/${uploaded.backupId}/restore`)).status).toBe(404)
    expect((await independent.get(`${other}?cursor=${uploaded.backupId}`)).status).toBe(200)
    const route = `${path}/${captured.backupId}`
    const file = join(vault, `${captured.backupId}.rsvol`)
    const bytes = await readFile(file)
    bytes[5] = 0
    await chmod(file, 0o600)
    await writeFile(file, bytes)
    expect((await user.post(`${route}/export`)).status).toBe(409)
    expect(
      (await user.post(`${route}/restore`, { targetId: "dr", name: "invalid", sha256: captured.sha256 }))
        .status,
    ).toBe(409)
    await rm(file)
    expect((await user.post(`${route}/export`)).status).toBe(503)
  }, 15000)

  it("revokes backup, receipt and replay access even with developer rights", async () => {
    const output = `${path}/${uploaded.backupId}/export`
    const key = randomUUID()
    const response = await user.post(output, {}, key)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).equals(archive)).toBe(true)
    await json(
      await owner.post(`${base}/members`, {
        kind: "user",
        subject: "recovery",
        role: "developer",
        volumeIds: [volume],
      }),
      201,
    )
    const live = (await user.post(output)).body?.getReader()
    if (!live) throw new Error("Missing download stream")
    expect((await live.read()).done).toBe(false)
    await json(
      await owner.post(`${base}/members/${grantId}/remove`, {}, randomUUID(), { "If-Match": '"1"' }),
    )
    await expect(live.closed).rejects.toThrow("Transfer ended")
    expect((await user.get(path)).status).toBe(403)
    expect((await user.post(output, {}, key)).status).toBe(403)
    expect((await user.get(`${base}/operations/${uploaded.operationId}`)).status).toBe(404)
    expect((await user.get(`${base}/operations/by-key/${key}`)).status).toBe(404)
    expect(await json(await user.get(`${base}/operations`))).toMatchObject({ items: [] })
    expect(
      (await user.get(`/v1/operations/${uploaded.operationId}`, { "X-Sandbox-Project": "alpha" }))
        .status,
    ).toBe(404)
  })
})
