// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { installScheduler, type NodeView, SchedulerTx } from "@sandbox/control"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { secret } from "../src/common.ts"
import {
  connect,
  createApp,
  deliverAudit,
  migrate,
  provision,
  syncDirectory,
  transaction,
} from "../src/index.ts"
import { provisionNode } from "../src/provision.ts"
import { fixtureProvider, issuer, login, origin } from "./identity.ts"

const url = process.env.SANDBOX_TEST_DATABASE_URL
const schema = () => `cp_test_${randomUUID().replaceAll("-", "")}`
const base = "/v2/projects/alpha"
const policy = {
  trustDomain: "dedicated",
  poolId: "isolated",
  arch: "arm64",
  imageDigest: `sha256:${"0".repeat(64)}`,
  maxConcurrent: 2,
  maxQueued: 100,
  softLimitMicros: 100000,
  hardLimitMicros: 200000,
  cpuSecondMicros: 1,
  gibSecondMicros: 1,
}

type HeadersMap = Record<string, string>
type App = Awaited<ReturnType<typeof createApp>>
const target = (app: App, headers: HeadersMap) => ({
  get: (path: string, extra: HeadersMap = {}) =>
    app.request(origin + path, { headers: { ...headers, ...extra } }),
  write: (path: string, body: unknown, extra: HeadersMap = {}, method = "POST") =>
    app.request(origin + path, {
      method,
      body: JSON.stringify(body),
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
        ...extra,
      },
    }),
})
type Client = ReturnType<typeof target>

async function body<T>(res: Response, status = 200): Promise<T> {
  if (res.status !== status) {
    const error = (await res.json()) as { error?: { code: string } }
    throw new Error(`Expected ${status}, got ${res.status} ${error.error?.code ?? ""}`)
  }
  return (await res.json()) as T
}

describe.skipIf(!url)("control plane with PostgreSQL", () => {
  const primary = schema()
  const retention = schema()
  let pool: Pool
  let archive: Pool
  let admin: Pool
  let app: App
  let owner: Client
  let provider: ReturnType<typeof fixtureProvider>
  const shutdown = new AbortController()
  const issueInput = {
    name: "build",
    permissions: ["runs:read", "runs:submit", "runs:cancel", "events:read"],
    ttlSeconds: 600,
  }
  const node = {
    nodeId: "worker",
    poolId: "alpha",
    arch: "arm64",
    capacity: 1,
    cpus: 2,
    memoryMB: 2048,
    location: "lab",
    failureDomain: "first",
    images: [policy.imageDigest],
    fingerprint: "0".repeat(64),
  }

  beforeAll(async () => {
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname))
      throw new Error("Use an isolated local PostgreSQL database")
    admin = new Pool({ connectionString: url, max: 1 })
    await admin.query(`CREATE SCHEMA ${primary}; CREATE SCHEMA ${retention}`)
    pool = new Pool({ connectionString: url, options: `-c search_path=${primary}`, max: 5 })
    archive = new Pool({ connectionString: url, options: `-c search_path=${retention}`, max: 2 })
    await migrate(pool, installScheduler)
    await migrate(pool, installScheduler)
    await transaction(pool, async (db) => {
      const scheduler = new SchedulerTx(db)
      for (const [projectId, ownerSubject] of [
        ["alpha", "owner"],
        ["bravo", "other"],
      ] as const) {
        await provision(db, scheduler, {
          organizationId: `org_${projectId}`,
          organizationName: "Organization",
          issuer,
          ownerSubject,
          projectId,
          projectName: "Same name",
          operatorSubject: "operator",
          policy: { ...policy, poolId: projectId, trustDomain: projectId },
        })
      }
    })
    provider = fixtureProvider()
    app = await createApp({
      pool,
      origin,
      identity: provider.identity,
      queue: (db) => new SchedulerTx(db),
      shutdown: shutdown.signal,
    })
    owner = target(app, await login(app, provider))
  }, 20000)

  afterAll(async () => {
    shutdown.abort()
    await pool?.end()
    await archive?.end()
    if (admin) {
      try {
        await admin.query(
          `DROP SCHEMA IF EXISTS ${retention} CASCADE; DROP SCHEMA IF EXISTS ${primary} CASCADE`,
        )
      } finally {
        await admin.end()
      }
    }
  })

  it("never reports success on a COMMIT that PostgreSQL rolled back", async () => {
    await expect(
      transaction(pool, async (client) => {
        await client.query("SELECT 1 / 0").catch(() => undefined)
        return "uncommitted"
      }),
    ).rejects.toMatchObject({ status: 503, code: "unknown_outcome" })
  })

  it("handles checked-out client errors without leaking listeners or connection details", async () => {
    if (!url) throw new Error("Missing test database")
    const service = connect(url)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      for (let i = 0; i < 12; i++) {
        const client = await service.connect()
        try {
          expect(client.listenerCount("error")).toBe(1)
          if (i === 11) client.emit("error", new Error("synthetic private data"))
        } finally {
          client.release(i === 11)
        }
      }
      expect(log.mock.calls).toEqual([["PostgreSQL connection interrupted"]])
      expect((await service.query("SELECT 1")).rowCount).toBe(1)
    } finally {
      log.mockRestore()
      await service.end()
    }
  })

  it("withdraws readiness while a migrated database is read-only", async () => {
    const replica = new Pool({
      connectionString: url,
      options: `-c search_path=${primary} -c default_transaction_read_only=on`,
      max: 1,
    })
    try {
      const reader = await createApp({ pool: replica, origin, queue: (db) => new SchedulerTx(db) })
      expect((await app.request(`${origin}/readyz`)).status).toBe(200)
      expect((await reader.request(`${origin}/healthz`)).status).toBe(200)
      const response = await reader.request(`${origin}/readyz`)
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ error: { code: "state_unavailable" } })
    } finally {
      await replica.end()
    }
  })

  it("consumes each bound challenge once and validates signed OIDC responses", async () => {
    const finish = await provider.begin(app, { sub: "new-user" })
    expect((await finish("")).status).toBe(400)
    expect((await finish()).status).toBe(303)
    expect((await finish()).status).toBe(401)
    const invalid = [
      { iss: "https://other.example" },
      { aud: "other" },
      { nonce: "other" },
      { exp: 1 },
      { auth_time: 1 },
    ]
    for (const override of invalid) {
      const complete = await provider.begin(app, override)
      expect((await complete()).status).toBe(401)
    }
    const forged = await provider.begin(app, {}, true)
    expect((await forged()).status).toBe(401)
    const fresh = target(app, await login(app, provider, { sub: "unknown" }))
    expect(await body(await fresh.get("/v2/projects"))).toEqual({ items: [] })
    expect((await fresh.get(`${base}/members`)).status).toBe(404)
  })

  it("checks the originating browser session before scoped reads and writes without clearing a replacement", async () => {
    const first = await body<{ credentialId: string; expiresAt: string; serverTime: string }>(
      await owner.get("/auth/session"),
    )
    expect(Date.parse(first.expiresAt)).toBeGreaterThan(Date.parse(first.serverTime))
    const bound = { "X-Sandbox-Session-Id": first.credentialId }
    expect((await owner.get("/v2/projects", bound)).status).toBe(200)
    const replacement = target(app, await login(app, provider, { sub: "owner" }))
    for (const path of ["/auth/session", "/v2/projects", `${base}/members`, "/v1/info"]) {
      const response = await replacement.get(path, { ...bound, "X-Sandbox-Project": "alpha" })
      expect(response.status).toBe(401)
      expect(response.headers.has("set-cookie")).toBe(false)
    }
    expect((await replacement.write("/auth/logout", {}, bound)).status).toBe(401)
    expect((await replacement.get("/v2/projects")).status).toBe(200)
    expect((await replacement.write("/auth/logout", {})).status).toBe(200)
  })

  it("binds project selection to issuer, subject and current permissions across v1 and v2", async () => {
    const projects = await body<{ items: { projectId: string }[] }>(await owner.get("/v2/projects"))
    expect(projects.items.map((p) => p.projectId)).toEqual(["alpha"])
    expect((await owner.get("/v1/info")).status).toBe(400)
    expect((await owner.get("/v1/info", { "X-Sandbox-Project": "bravo" })).status).toBe(404)
    expect((await owner.get(`${base}/members`, { "X-Sandbox-Project": "bravo" })).status).toBe(400)
    expect((await owner.get("/v2/projects/bravo/members")).status).toBe(404)
    expect((await owner.get(`${base}/nodes`)).status).toBe(403)
    expect(
      (await owner.get("/v1/volumes/other/file?path=secret", { "X-Sandbox-Project": "alpha" })).status,
    ).toBe(403)
    expect(
      (await owner.write("/v2/projects", { organizationId: "org_bravo", name: "Unsafe" })).status,
    ).toBe(403)
    const created = await body<{ projectId: string }>(
      await owner.write("/v2/projects", { organizationId: "org_alpha", name: "Another" }),
      201,
    )
    expect((await owner.get(`/v2/projects/${created.projectId}/members`)).status).toBe(200)
    const input = { kind: "user", subject: "someone", role: "viewer" }
    for (const headers of [
      { origin: "https://other.example" },
      { "X-CSRF-Token": "missing" },
    ] as HeadersMap[]) {
      expect((await owner.write(`${base}/members`, input, headers)).status).toBe(403)
    }
    expect((await owner.write(`${base}/members`, { ...input, role: "operator" })).status).toBe(403)
    expect(
      (await owner.write(`${base}/members`, { ...input, subject: "owner", role: "developer" })).status,
    ).toBe(403)
    expect((await owner.write(`${base}/members`, { ...input, unknown: true })).status).toBe(400)
  })

  it("applies directory reductions to active cookies and enforces versioned role writes", async () => {
    const group = await body<{ id: string }>(
      await owner.write(`${base}/members`, {
        kind: "group",
        subject: "team",
        role: "developer",
        volumeIds: ["one"],
      }),
      201,
    )
    const claims = { sub: "member", groups: ["team"] }
    const user = target(app, await login(app, provider, claims))
    expect((await user.get(`${base}/runs`)).status).toBe(200)
    expect((await user.write(`${base}/runs`, { command: ["true"], volumeId: "two" })).status).toBe(403)
    expect(
      (await owner.write(`${base}/members/${group.id}`, { role: "viewer" }, {}, "PUT")).status,
    ).toBe(428)
    const edit = () =>
      owner.write(`${base}/members/${group.id}`, { role: "viewer" }, { "If-Match": '"1"' }, "PUT")
    expect((await Promise.all([edit(), edit()])).map((r) => r.status).sort()).toEqual([200, 412])
    expect((await user.write(`${base}/runs`, { command: ["true"] })).status).toBe(403)
    await transaction(pool, (db) =>
      syncDirectory(db, { issuer, subject: "member", enabled: true, groups: [], revision: "1" }),
    )
    expect((await user.get(`${base}/runs`)).status).toBe(401)
    const refreshed = target(app, await login(app, provider, claims))
    expect((await refreshed.get(`${base}/runs`)).status).toBe(404)
    await transaction(pool, (db) =>
      syncDirectory(db, { issuer, subject: "member", enabled: false, groups: [], revision: "2" }),
    )
    expect((await (await provider.begin(app, claims))()).status).toBe(403)
    expect(
      (await owner.write(`${base}/members/${group.id}/remove`, {}, { "If-Match": '"2"' })).status,
    ).toBe(200)
  })

  it("ends an open browser stream within five seconds of directory group removal", async () => {
    await body(
      await owner.write(`${base}/members`, {
        kind: "group",
        subject: "watchers",
        role: "viewer",
      }),
      201,
    )
    const claims = { sub: "observer", groups: ["watchers"] }
    const user = target(app, await login(app, provider, claims))
    const { credentialId } = await body<{ credentialId: string }>(await user.get("/auth/session"))
    const bound = { "X-Sandbox-Session-Id": credentialId }
    const { cursor } = await body<{ cursor: string }>(await user.get(`${base}/projection`, bound))
    const headers = { ...bound, "Last-Event-ID": cursor }
    const stream = await user.get(`${base}/events`, headers)
    expect(stream.status).toBe(200)
    const reader = stream.body?.getReader()
    if (!reader) throw Error("Missing stream")
    const read = async () => new TextDecoder().decode((await reader.read()).value)
    try {
      expect(await read()).toContain(": connected")
      const before = performance.now()
      await transaction(pool, (db) =>
        syncDirectory(db, {
          issuer,
          subject: claims.sub,
          enabled: true,
          groups: [],
          revision: "1",
        }),
      )
      for (const endpoint of ["/projection", "/runs", "/events?poll=1"]) {
        expect((await user.get(base + endpoint, headers)).status).toBe(401)
      }
      const reset = await read()
      expect(reset).toContain("event: reset")
      expect(reset).toContain("unauthorized")
      expect((await reader.read()).done).toBe(true)
      expect(performance.now() - before).toBeLessThan(5000)
      const replacement = target(app, await login(app, provider, claims))
      expect((await replacement.get(`${base}/projection`)).status).toBe(404)
      expect((await owner.get(`${base}/projection`)).status).toBe(200)
    } finally {
      await reader.cancel()
    }
  }, 10000)

  it("issues a secret once under concurrent admission, supports receipt recovery and revokes both generations", async () => {
    const path = `${base}/service-accounts`
    const opKey = randomUUID()
    const create = () => owner.write(path, issueInput, { "Idempotency-Key": opKey })
    const results = await Promise.all([create(), create()])
    const accounts = await Promise.all(
      results.map((r) => body<{ token?: string; id: string; operationId: string }>(r, 201)),
    )
    expect(accounts.filter((a) => a.token).length).toBe(1)
    const issued = accounts.find((a) => a.token)
    if (!issued?.token) throw new Error("No secret delivered")
    const receipt = await body<{ id: string; resourceId: string }>(
      await owner.get(`${base}/operations/by-key/${opKey}`),
    )
    expect(receipt.id).toBe(issued.operationId)
    expect(receipt.resourceId).toBe(issued.id)
    expect(
      (await owner.write(path, { ...issueInput, name: "other" }, { "Idempotency-Key": opKey })).status,
    ).toBe(409)
    const bearer = { Authorization: `Bearer ${issued.token}` }
    const service = target(app, bearer)
    const profile = await body<{ authzVersion: string }>(await service.get("/v1/info"))
    const grants = await body<{ items: { authzVersion: string }[] }>(await service.get("/v2/projects"))
    expect(profile.authzVersion).toBeTruthy()
    expect(profile.authzVersion).toBe(grants.items[0]?.authzVersion)
    expect((await service.get("/v1/info", { "X-Sandbox-Project": "bravo" })).status).toBe(404)
    expect((await service.get(`${base}/audit`)).status).toBe(403)
    expect((await service.get(`${base}/nodes/worker/impact`)).status).toBe(403)
    expect((await service.write(path, issueInput)).status).toBe(403)
    expect((await owner.get("/auth/session", bearer)).status).toBe(400)
    expect((await service.write("/v1/jobs", { command: ["true"] })).status).toBe(429)
    const next = await body<{ token: string }>(
      await owner.write(`${path}/${issued.id}/rotate`, { ttlSeconds: 300 }, { "If-Match": '"1"' }),
    )
    expect((await service.get("/v1/info")).status).toBe(401)
    const replacement = target(app, { Authorization: `Bearer ${next.token}` })
    expect((await replacement.get("/v1/info")).status).toBe(200)
    expect((await owner.write(`${path}/${issued.id}/revoke`, {}, { "If-Match": '"2"' })).status).toBe(
      200,
    )
    expect((await replacement.get("/v1/info")).status).toBe(401)
    const stored = await pool.query("SELECT response FROM cp_receipts")
    for (const value of [issued.token, next.token, opKey])
      expect(JSON.stringify(stored.rows).includes(value)).toBe(false)
  })

  it("admits once, correlates the queue receipt and resumes SSE only in the original scope", async () => {
    const issued = await body<{ token: string; id: string }>(
      await owner.write(`${base}/service-accounts`, issueInput),
      201,
    )
    const client = target(app, { Authorization: `Bearer ${issued.token}` })
    const snapshot = await body<{ cursor: string; authzVersion: string }>(
      await client.get(`${base}/projection`),
    )
    const resume = { "Last-Event-ID": snapshot.cursor }
    expect((await client.get(`${base}/events`)).status).toBe(410)
    expect((await owner.get(`${base}/events`, resume)).status).toBe(410)
    const command = { command: ["true", "sensitive-marker"] }
    const opKey = randomUUID()
    const submit = () => client.write(`${base}/runs`, command, { "Idempotency-Key": opKey })
    const res = await submit()
    const run = await body<{ state: string; runId: string; operationId: string; revision: string }>(
      res,
      202,
    )
    expect(run.state).toBe("queued")
    expect(res.headers.get("x-operation-id")).toBe(run.operationId)
    expect(await body(await submit(), 202)).toEqual(run)
    expect((await body<{ items: unknown[] }>(await client.get(`${base}/runs`))).items).toHaveLength(1)
    expect((await client.get(`${base}/operations/${run.operationId}`)).status).toBe(200)
    const page = await body<{ items: { previous: string; id: string }[]; cursor: string }>(
      await client.get(`${base}/events?poll=1`, resume),
    )
    expect(page.items[0]?.previous).toBe(snapshot.cursor)
    expect(JSON.stringify(page)).not.toContain("sensitive-marker")
    const stream = await client.get(`${base}/events`, resume)
    expect(stream.headers.get("content-type")).toContain("text/event-stream")
    const reader = stream.body?.getReader()
    if (!reader) throw new Error("Missing response stream")
    const read = async () => new TextDecoder().decode((await reader.read()).value)
    try {
      expect(await read()).toContain(": connected")
      const batch = await read()
      expect(batch).toContain(`id: ${page.items[0]?.id}`)
      expect(batch).toContain("event: change")
      expect(batch).not.toContain("sensitive-marker")
      await body(
        await client.write(`${base}/runs/${run.runId}/cancel`, {}, { "If-Match": `"${run.revision}"` }),
        202,
      )
      const next = await body<{ items: { previous: string }[] }>(
        await client.get(`${base}/events?poll=1`, { "Last-Event-ID": page.cursor }),
      )
      expect(next.items[0]?.previous).toBe(page.cursor)
      const before = performance.now()
      await body(
        await owner.write(`${base}/service-accounts/${issued.id}/revoke`, {}, { "If-Match": '"1"' }),
      )
      let reset = await read()
      if (!reset.includes("reset")) reset = await read()
      expect(reset).toContain("event: reset")
      expect(performance.now() - before).toBeLessThan(5000)
      expect((await reader.read()).done).toBe(true)
    } finally {
      await reader.cancel()
    }
  }, 10000)

  it("keeps other accounts' runs out of list cursors, snapshots and resumable changes", async () => {
    const issue = async () => {
      const grant = await body<{ token: string }>(
        await owner.write(`${base}/service-accounts`, issueInput),
        201,
      )
      return target(app, { Authorization: `Bearer ${grant.token}` })
    }
    const mine = await issue()
    const other = await issue()
    const before = await body<{ cursor: string }>(await mine.get(`${base}/projection`))
    const submit = async (c: Client) =>
      body<{ runId: string }>(await c.write(`${base}/runs`, { command: ["true"] }), 202)
    const first = await submit(mine)
    const hidden = await submit(other)
    const second = await submit(mine)
    await submit(other)
    const page = await body<{ items: { runId: string }[]; nextCursor: string }>(
      await mine.get(`${base}/runs?limit=1`),
    )
    expect(page.items[0]?.runId).toBe(second.runId)
    expect(page.nextCursor).toBe(second.runId)
    const next = await body<{ items: { runId: string }[] }>(
      await mine.get(`${base}/runs?limit=1&cursor=${page.nextCursor}`),
    )
    expect(next.items[0]?.runId).toBe(first.runId)
    expect((await mine.get(`${base}/runs?cursor=${hidden.runId}`)).status).toBe(404)
    expect((await mine.get(`${base}/runs/${hidden.runId}`)).status).toBe(404)
    const summary = await body<{ runs: { runId: string }[] }>(await mine.get(`${base}/projection`))
    expect(summary.runs.map((run) => run.runId)).toEqual([second.runId, first.runId])
    const events = await body<{ items: { id: string; previous: string; resourceId: string }[] }>(
      await mine.get(`${base}/events?poll=1`, { "Last-Event-ID": before.cursor }),
    )
    let cursor = before.cursor
    expect(events.items.length).toBeGreaterThan(0)
    for (const item of events.items) {
      expect(item.previous).toBe(cursor)
      expect(item.resourceId).not.toBe(hidden.runId)
      cursor = item.id
    }
  })

  it("projects cancellation per run across mixed viewer and developer roles", async () => {
    for (const [kind, subject, role] of [
      ["user", "mixed", "viewer"],
      ["group", "builders", "developer"],
    ]) {
      await body(await owner.write(`${base}/members`, { kind, subject, role }), 201)
    }
    const mixed = target(app, await login(app, provider, { sub: "mixed", groups: ["builders"] }))
    const submit = async (c: Client) =>
      body<{ runId: string; revision: string }>(
        await c.write(`${base}/runs`, { command: ["true"] }),
        202,
      )
    const issued = await body<{ token: string }>(
      await owner.write(`${base}/service-accounts`, issueInput),
      201,
    )
    const service = target(app, { Authorization: `Bearer ${issued.token}` })
    const mine = await submit(mixed),
      other = await submit(service)
    type Row = { runId: string; canCancel: boolean }
    const path = `${base}/runs/`
    for (const [run, allowed] of [
      [mine, true],
      [other, false],
    ] as const) {
      expect(await body<Row>(await mixed.get(path + run.runId))).toMatchObject({ canCancel: allowed })
      expect(await body<Row>(await owner.get(path + run.runId))).toMatchObject({ canCancel: false })
    }
    const snapshot = await body<{ runs: Row[] }>(await mixed.get(`${base}/projection`))
    const page = await body<{ items: Row[]; nextCursor: string }>(
      await mixed.get(`${base}/runs?limit=1`),
    )
    expect(page.items[0]).toMatchObject({ runId: other.runId, canCancel: false })
    const next = await body<{ items: Row[] }>(
      await mixed.get(`${base}/runs?limit=1&cursor=${page.nextCursor}`),
    )
    expect(next.items[0]).toMatchObject({ runId: mine.runId, canCancel: true })
    expect(snapshot.runs.slice(0, 2)).toEqual([page.items[0], next.items[0]])
    const cancel = (r: typeof mine) =>
      mixed.write(`${path + r.runId}/cancel`, {}, { "If-Match": JSON.stringify(r.revision) })
    expect((await cancel(other)).status).toBe(403)
    expect((await cancel(mine)).status).toBe(202)
    expect(await body<Row>(await mixed.get(path + mine.runId))).toMatchObject({ canCancel: false })
  })

  it("returns an exact storage sum across pages and reverts to a number after a reversal", async () => {
    const from = "2025-06-01T00:00:00.000Z"
    const to = "2025-06-02T00:00:00.000Z"
    const window = "?" + new URLSearchParams({ from, to })
    await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      for (const [entryId, units] of [
        ["disk", Number.MAX_SAFE_INTEGER],
        ["increment", 2],
      ] as const) {
        await tx.recordUsage("alpha", {
          entryId,
          resourceId: entryId,
          meter: "snapshot_byte_ms",
          rule: "v1",
          evidence: "storage",
          startAt: from,
          endAt: to,
          units,
          micros: 3,
          disposition: "confirmed",
        })
      }
    })
    const expected = { units: { snapshot_byte_ms: "9007199254740993" }, confirmedMicros: 6 }
    expect(await body(await owner.get(base + "/costs" + window))).toMatchObject(expected)
    const list = base + "/ledger" + window + "&limit=1&summary="
    const page = await body<{ revision: string; nextCursor: string }>(await owner.get(list + "include"))
    expect(page).toMatchObject({ costs: expected, items: [{ units: Number.MAX_SAFE_INTEGER }] })
    const next = list + page.revision + "&cursor=" + page.nextCursor
    expect(await body(await owner.get(next))).not.toHaveProperty("costs")
    await transaction(pool, (db) =>
      new SchedulerTx(db).reverseUsage("alpha", "increment", "undo", "review"),
    )
    expect(await body(await owner.get(next))).toMatchObject({
      costs: { units: { snapshot_byte_ms: Number.MAX_SAFE_INTEGER }, confirmedMicros: 3 },
    })
  })

  it("scopes ledger pages and costs to the authorized project, window and role", async () => {
    const from = "2026-01-01T00:00:00.000Z"
    const to = "2026-01-02T00:00:00.000Z"
    await transaction(pool, async (db) => {
      const q = new SchedulerTx(db)
      // Keep PostgreSQL microseconds intact and insert the tied entries in reverse ID order.
      const earlier = "2026-01-02T00:00:00.123456Z"
      const later = "2026-01-02T00:00:00.123457Z"
      for (const [projectId, entryId, startAt, endAt, recordedAt, micros] of [
        ["alpha", "alpha2", from, to, later, 2],
        ["alpha", "alpha1", from, to, later, 1],
        ["alpha", "at-from", from, from, earlier, 3],
        ["alpha", "at-to", to, to, earlier, 4],
        ["bravo", "bravo1", from, to, earlier, 1],
      ] as const) {
        await q.recordUsage(projectId, {
          entryId,
          resourceId: entryId,
          meter: "volume_byte_ms",
          rule: "v1",
          evidence: "test",
          startAt,
          endAt,
          units: 100,
          micros,
          disposition: "confirmed",
        })
        await db.query("UPDATE sc_usage SET recorded_at=$3 WHERE project_id=$1 AND entry_id=$2", [
          projectId,
          entryId,
          recordedAt,
        ])
      }
    })
    const window = `?${new URLSearchParams({ from, to })}`
    const ledger = `${base}/ledger${window}&limit=1`
    const expected = ["at-from", "alpha1", "alpha2"]
    let cursor: string | undefined
    for (const entryId of expected) {
      const page = await body<{ items: { entryId: string }[]; nextCursor?: string }>(
        await owner.get(cursor ? `${ledger}&cursor=${cursor}` : ledger),
      )
      expect(page.items.map((item) => item.entryId)).toEqual([entryId])
      expect(page.nextCursor).toBe(entryId === expected.at(-1) ? undefined : entryId)
      cursor = page.nextCursor
    }
    for (const invalid of ["bravo1", "at-to"]) {
      expect((await owner.get(`${ledger}&cursor=${invalid}`)).status).toBe(410)
    }
    const cost = await body<{ confirmedMicros: number; sourceIds: string[] }>(
      await owner.get(`${base}/costs${window}`),
    )
    expect(cost.confirmedMicros).toBe(6)
    expect(cost.sourceIds).toEqual(expected)
    expect(await body(await owner.get(`${ledger}&cursor=alpha2`))).toEqual({ items: [] })
    const initial = await body<{ revision: string; costs: typeof cost }>(
      await owner.get(`${ledger}&summary=include`),
    )
    expect(initial.costs).toEqual(cost)
    expect(initial.revision).toMatch(/^[a-f0-9]{64}$/)
    const follow = `${ledger}&cursor=at-from&summary=${initial.revision}`
    const reused = await body<{ revision: string }>(await owner.get(follow))
    expect(reused.revision).toBe(initial.revision)
    expect(reused).not.toHaveProperty("costs")
    const shifted = await body<{ revision: string }>(
      await owner.get(`${base}/ledger?from=${to}&to=2026-01-03T00:00:00Z&summary=${initial.revision}`),
    )
    expect(shifted.revision).not.toBe(initial.revision)
    expect(shifted).toMatchObject({ costs: { confirmedMicros: 4 } })
    await transaction(pool, (db) =>
      new SchedulerTx(db).reverseUsage("alpha", "alpha2", "undo-alpha2", "review"),
    )
    const fresh = await body<{ revision: string }>(await owner.get(follow))
    expect(fresh.revision).not.toBe(initial.revision)
    expect(fresh).toMatchObject({ costs: { confirmedMicros: 4, reversals: ["undo-alpha2"] } })
    expect((await owner.get(`${ledger}&summary=invalid`)).status).toBe(400)
    expect((await owner.get(`${base}/costs?from=${from}&to=${from}`)).status).toBe(400)
    expect((await owner.get(`${base}/ledger${window}&from=${to}`)).status).toBe(400)
    expect((await owner.get(`${base}/costs?from=${from}&to=2028-01-01T00:00:00Z`)).status).toBe(400)
    expect((await owner.get(`/v2/projects/bravo/costs${window}`)).status).toBe(404)
    const issue = await body<{ token: string }>(
      await owner.write(`${base}/service-accounts`, issueInput),
      201,
    )
    const service = target(app, { Authorization: `Bearer ${issue.token}` })
    expect((await service.get(follow)).status).toBe(403)
    expect((await service.get(`${base}/costs${window}`)).status).toBe(403)
  })

  it("keeps policy updates with admins and dedicated node drain with operators", async () => {
    const data = await body<{ revision: string }>(await owner.get(`${base}/policies`))
    const change = () =>
      owner.write(`${base}/policies`, { maxQueued: 80 }, { "If-Match": `"${data.revision}"` }, "PUT")
    expect((await change()).status).toBe(200)
    expect((await change()).status).toBe(412)
    const operator = target(app, await login(app, provider, { sub: "operator" }))
    await expect(
      transaction(pool, (db) => provisionNode(db, new SchedulerTx(db), { projectId: "bravo", node })),
    ).rejects.toThrow("forbidden")
    await transaction(pool, (db) => provisionNode(db, new SchedulerTx(db), { projectId: "alpha", node }))
    const status = await body<{ items: NodeView[] }>(await operator.get(`${base}/nodes`))
    const worker = status.items.find((item) => item.nodeId === node.nodeId)
    const headers = { "If-Match": `"${worker?.revision}"` }
    const impact = `${base}/nodes/worker/impact`
    expect((await owner.get(impact)).status).toBe(403)
    expect((await operator.get("/v2/projects/bravo/nodes/worker/impact")).status).toBe(404)
    const preview = await operator.get(impact)
    expect(preview.headers.get("cache-control")).toBe("no-store")
    expect(await body(preview)).toEqual({ ...worker, runIds: [] })
    const path = `${base}/nodes/worker/drain`
    expect((await owner.write(path, {}, headers)).status).toBe(403)
    expect((await operator.write(path, {})).status).toBe(428)
    const drained = await body<{ state: string }>(await operator.write(path, {}, headers))
    expect(drained.state).toBe("draining")
    expect((await operator.write(path, {}, headers)).status).toBe(412)
    expect((await operator.get(`${base}/members`)).status).toBe(403)
  })

  it("returns only uncleaned run IDs for the selected project and node at 10000 slots", async () => {
    const operator = target(app, await login(app, provider, { sub: "operator" }))
    const path = "/v2/projects/bravo/nodes/batch/impact"
    await transaction(pool, async (db) => {
      const q = new SchedulerTx(db)
      for (const [nodeId, pin] of [
        ["batch", "1"],
        ["spare", "2"],
      ] as const) {
        await provisionNode(db, q, {
          projectId: "bravo",
          node: { ...node, nodeId, poolId: "bravo", capacity: 10000, fingerprint: pin.repeat(64) },
        })
      }
      // Excluded IDs sort first so an incorrect filter cannot hide behind the limit.
      await db.query(
        `INSERT INTO sc_runs(run_id,project_id,operation_id,credential_id,cpus,memory_mb,
         timeout_seconds,image,rates,reserve,state,node_id,deadline,command,cleanup,finished_at)
         SELECT id,project,id,'submitter',1,256,60,$1,'{}',0,state,worker,now()+interval '1 hour',
           CASE WHEN state='assigned' THEN '["workload-marker"]'::jsonb END,
           state='succeeded',CASE WHEN state='succeeded' THEN now() END
         FROM (
           SELECT 'batch_'||lpad(i::text,5,'0'),'bravo','batch',
             CASE i WHEN 1 THEN 'running' WHEN 2 THEN 'canceling' WHEN 3 THEN 'recovery' ELSE 'assigned' END
           FROM generate_series(10000,1,-1) AS i
           UNION ALL VALUES ('a_cleaned','bravo','batch','succeeded'),('a_other','bravo','spare','assigned'),
             ('a_foreign','alpha','batch','running'),('a_waiting','bravo',NULL,'queued')
         ) AS entries(id,project,worker,state)`,
        [policy.imageDigest],
      )
    })
    expect(await body(await operator.get(path))).toEqual({
      nodeId: "batch",
      state: "offline",
      revision: expect.stringMatching(/^\d+$/),
      capacity: 10000,
      active: 10000,
      runIds: Array.from({ length: 10000 }, (_, i) => `batch_${String(i + 1).padStart(5, "0")}`),
    })
    await pool.query("UPDATE sc_runs SET node_id='batch' WHERE run_id='a_other'")
    expect((await operator.get(path)).status).toBe(503)
  })

  it("keeps impact atomic and rejects an equal-count replacement with the old If-Match", async () => {
    const headers = await login(app, provider, { sub: "operator" })
    const operator = target(app, headers)
    const path = `${base}/nodes/swap`
    const [first, next] = await transaction(pool, async (db) => {
      const q = new SchedulerTx(db)
      const actor = { projectId: "alpha", credentialId: "submitter" }
      await provisionNode(db, q, {
        projectId: actor.projectId,
        node: { ...node, nodeId: "swap", fingerprint: "3".repeat(64) },
      })
      const first = await q.submit(actor, "swap-first", { command: ["true"] })
      const next = await q.submit(actor, "swap-next", { command: ["true"] })
      await db.query(
        `INSERT INTO sc_attempts(attempt_id,run_id,node_id,lease_until,intent_at)
         VALUES ('recovering',$1,'swap',now(),now())`,
        [first.runId],
      )
      await db.query(
        "UPDATE sc_runs SET state='recovery',node_id='swap',attempt_id='recovering',command=NULL WHERE run_id=$1",
        [first.runId],
      )
      return [first.runId, next.runId] as const
    })

    // Commit cleanup and a replacement on another connection between the
    // node view and ID reads. Only project activity changes the node revision.
    class Replacing extends SchedulerTx {
      override async nodes(projectId: string) {
        const items = await super.nodes(projectId)
        await transaction(pool, async (db) => {
          await new SchedulerTx(db).resolve("recovering", {
            outcome: "interrupted",
            durationMs: 0,
            cleanupReceipt: "swap-cleanup",
          })
          await db.query("UPDATE sc_runs SET state='assigned',node_id='swap' WHERE run_id=$1", [next])
        })
        return items
      }
    }
    const reader = await createApp({ pool, origin, queue: (db) => new Replacing(db) })
    const before = await body<NodeView>(await target(reader, headers).get(`${path}/impact`))
    expect(before).toMatchObject({ active: 1, runIds: [first] })
    const after = await body<NodeView>(await operator.get(`${path}/impact`))
    expect(after).toMatchObject({ active: 1, runIds: [next] })
    expect(after.revision).not.toBe(before.revision)
    const drain = (revision: string) =>
      operator.write(`${path}/drain`, {}, { "If-Match": JSON.stringify(revision) })
    expect(await body(await drain(before.revision), 412)).toMatchObject({
      error: { code: "revision_mismatch" },
    })
    expect(await body(await drain(after.revision))).toMatchObject({ state: "draining", active: 1 })
  })

  it.each(["dedicated", "hardware"] as const)(
    "rejects project impact and drain on a shared %s pool",
    async (isolation) => {
      const projectId = `shared-${isolation}`
      const organizationId = `org_${projectId}`
      await transaction(pool, async (db) => {
        const q = new SchedulerTx(db)
        await provision(db, q, {
          organizationId,
          organizationName: "Shared",
          issuer,
          ownerSubject: "shared-owner",
          projectId,
          projectName: "Shared",
          operatorSubject: "operator",
        })
        const config = {
          ...policy,
          arch: "arm64",
          organizationId,
          poolId: projectId,
          isolation,
        } as const
        await q.configureProject({ ...config, projectId })
        if (isolation === "dedicated") await q.configureProject({ ...config, projectId: "sibling" })
        const pin = isolation === "dedicated" ? "4" : "5"
        await provisionNode(db, q, {
          projectId,
          node: { ...node, nodeId: projectId, poolId: projectId, fingerprint: pin.repeat(64) },
        })
      })
      const operator = target(app, await login(app, provider, { sub: "operator" }))
      const path = `/v2/projects/${projectId}/nodes/${projectId}`
      const denied = { error: { code: "shared_pool" } }
      expect(await body(await operator.get(`${path}/impact`), 403)).toMatchObject(denied)
      expect(
        await body(await operator.write(`${path}/drain`, {}, { "If-Match": '"1"' }), 403),
      ).toMatchObject(denied)
    },
  )

  it("filters v1 metadata and enforces per-volume reads before reaching a trusted gateway", async () => {
    const token = secret()
    const reader = await createApp({
      pool,
      origin,
      queue: (db) => new SchedulerTx(db),
      readers: new Map([["alpha", { origin: "https://reader.example", token }]]),
    })
    const headers = await login(app, provider, { sub: "reader" })
    const member = await body<{ id: string }>(
      await owner.write(`${base}/members`, {
        subject: "reader",
        kind: "user",
        role: "developer",
        volumeIds: ["visible"],
      }),
      201,
    )
    const client = target(reader, { ...headers, "X-Sandbox-Project": "alpha" })
    const upstream = vi.fn(async (input: URL, init: RequestInit) => {
      expect(input.origin).toBe("https://reader.example")
      expect(init.redirect).toBe("error")
      expect(new Headers(init.headers).get("authorization") === `Bearer ${token}`).toBe(true)
      expect(new Headers(init.headers).has("cookie")).toBe(false)
      if (input.pathname === "/v1/volumes")
        return Response.json({
          items: ["visible", "hidden"].map((id) => ({
            id,
            name: id,
            state: "ready",
            createdAt: "2026-01-01T00:00:00Z",
            unknown: "private",
          })),
        })
      if (input.pathname === "/v1/jobs")
        return Response.json({
          items: ["visible", "hidden"].map((volumeId) => ({
            id: volumeId,
            volumeId,
            operationId: volumeId,
            createdAt: "2026-01-01T00:00:00Z",
            state: "succeeded",
            cleanup: true,
            stdout: "private",
          })),
        })
      if (input.pathname === "/v1/volumes/visible/file") return new Response("bytes")
      throw new Error("Unknown upstream call")
    })
    vi.stubGlobal("fetch", upstream)
    try {
      expect((await client.get("/v1/volumes/hidden/file?path=one")).status).toBe(404)
      expect((await client.get("/v1/volumes/visible/export")).status).toBe(403)
      expect(upstream).not.toHaveBeenCalled()
      for (const route of ["/v1/volumes", "/v1/jobs"]) {
        const items = await body<{ items: { id: string }[] }>(await client.get(route))
        expect(items.items.map((item) => item.id)).toEqual(["visible"])
        expect(JSON.stringify(items)).not.toContain("private")
        if (route === "/v1/jobs") expect(items.items[0]).toMatchObject({ stdout: "", stderr: "" })
      }
      const download = await client.get("/v1/volumes/visible/file?path=one")
      expect(await download.text()).toBe("bytes")
      await body(await owner.write(`${base}/members/${member.id}/remove`, {}, { "If-Match": '"1"' }))
      expect((await client.get("/v1/volumes/visible/file?path=one")).status).toBe(404)
      expect(upstream).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("requires recent authentication for exports, captures denials and retains an independent copy", async () => {
    await body(
      await owner.write(`${base}/members`, { kind: "user", subject: "review", role: "auditor" }),
      201,
    )
    const stale = target(
      app,
      await login(app, provider, { sub: "review", auth_time: Math.floor(Date.now() / 1000) - 500 }),
    )
    expect((await stale.write(`${base}/audit/export`, {})).status).toBe(403)
    const auditor = target(app, await login(app, provider, { sub: "review" }))
    const audit = await body<{ items: { action: string; result: string }[] }>(
      await auditor.write(`${base}/audit/export`, {}),
    )
    expect(audit.items.some((row) => row.action === "audit.export" && row.result === "denied")).toBe(
      true,
    )
    expect(JSON.stringify(audit)).not.toContain("sensitive-marker")
    const list = await body<{ items: { action: string }[]; nextCursor: string }>(
      await auditor.get(`${base}/audit?limit=1`),
    )
    expect(list.items[0]?.action).toBe("audit.export")
    expect((await auditor.get(`${base}/audit?cursor=${list.nextCursor}`)).status).toBe(200)
    expect((await auditor.get("/v2/projects/bravo/audit")).status).toBe(404)
    await expect(deliverAudit(pool, archive)).rejects.toThrow()
    await archive.query(await readFile(new URL("../migrations/retention.sql", import.meta.url), "utf8"))
    const batch = await pool.query<{ id: string; seq: string }>(
      "SELECT id,seq FROM cp_delivery JOIN cp_audit USING(seq) ORDER BY seq LIMIT 100",
    )
    expect(batch.rows.length).toBeGreaterThan(0)
    const conflict = batch.rows[0]?.id
    await archive.query(
      "INSERT INTO sandbox_audit_archive(id,record) VALUES($1,jsonb_build_object('id',$1::text,'result','different'))",
      [conflict],
    )
    await expect(deliverAudit(pool, archive)).rejects.toThrow("Audit archive receipt mismatch")
    expect((await pool.query("SELECT seq FROM cp_delivery ORDER BY seq LIMIT 100")).rows).toEqual(
      batch.rows.map(({ seq }) => ({ seq })),
    )
    expect((await archive.query("SELECT id FROM sandbox_audit_archive")).rowCount).toBe(1)
    // Only this test's archive owner removes the deliberately conflicting fixture.
    await archive.query("DELETE FROM sandbox_audit_archive WHERE id=$1", [conflict])
    expect(await deliverAudit(pool, archive)).toBe(batch.rows.length)
    // Simulate a committed archive transaction with an unacknowledged source batch.
    await pool.query("INSERT INTO cp_delivery(seq) SELECT unnest($1::bigint[])", [
      batch.rows.map((r) => r.seq),
    ])
    expect(await deliverAudit(pool, archive)).toBe(batch.rows.length)
    expect(await deliverAudit(pool, archive)).toBe(0)
    const copied = await archive.query("SELECT record FROM sandbox_audit_archive")
    expect(copied.rowCount).toBe((await pool.query("SELECT id FROM cp_audit")).rowCount)
    expect(JSON.stringify(copied.rows)).not.toContain("sensitive-marker")
    await expect(pool.query("DELETE FROM cp_audit")).rejects.toThrow("append only")
    expect((await auditor.write("/auth/logout", {})).status).toBe(200)
    expect((await auditor.get(`${base}/audit`)).status).toBe(401)
  })
})
