// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest"
import { type Change, type ProjectStatus, type RunView, SandboxClient } from "../src/index.js"
import { deferred, info, job, ok, problem, server } from "./fixtures.js"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function stream(mime = "text/event-stream") {
  const encoder = new TextEncoder()
  let sink!: ReadableStreamDefaultController<Uint8Array>
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        sink = controller
      },
    }),
    { headers: { "Content-Type": mime } },
  )
  const send = (line: string) => sink.enqueue(encoder.encode(line))
  return {
    response,
    send,
    finish: () => sink.close(),
    frame: (data: unknown) => send(`${JSON.stringify(data)}\n`),
  }
}
const run: RunView = {
  projectId: "p",
  operationId: "op",
  runId: "r",
  state: "queued",
  cleanup: false,
  createdAt: job.createdAt,
  deadline: job.createdAt,
  revision: "9007199254740992",
}
const view = {
  projectId: "p",
  authzVersion: "grants",
  cursor: "first",
  runs: [run],
  nodes: [{ nodeId: "n", state: "ready", active: 0, capacity: 2, revision: "1" }],
}
const change: Change = {
  id: "second",
  previous: "first",
  entity: "run",
  resourceId: "r",
  revision: "9007199254740993",
  kind: "changed",
  projectId: "p",
  authzVersion: "grants",
}
const event = (value: Change) =>
  `event: change\r\nid: ${value.id}\r\ndata: ${JSON.stringify(value)}\r\n\r\n`
describe("authorized project projections", () => {
  it("deduplicates split SSE frames, compares decimal revisions, resumes after a gap and clears on scope change", async () => {
    const a = stream(),
      b = stream()
    let snapshots = 0
    const fresh = { ...view, cursor: "fresh", runs: [], nodes: [] }
    const fake = server((call) => {
      if (call.path.endsWith("/projection")) return ok(snapshots++ === 0 ? view : fresh)
      if (call.path.endsWith("/events")) return snapshots === 1 ? a.response : b.response
      return ok({ ...run, revision: change.revision, state: "running" })
    })
    const expired = vi.fn()
    const client = new SandboxClient("test", { fetch: fake.fetch, projectId: "p", expired })
    const statuses: ProjectStatus[] = []
    const watch = client.watchProject({ onStatus: (status) => statuses.push(status) })
    const rejected = expect(watch).rejects.toMatchObject({ status: 403 })
    await vi.waitFor(() => expect(statuses).toContain("live"))
    expect(client.peek("projection")).toEqual(view)
    const first = event(change)
    a.send(first.slice(0, 18))
    a.send(
      first.slice(18) +
        first +
        event({ ...change, id: "third", previous: "second", revision: run.revision }),
    )
    await vi.waitFor(() => expect(client.peek("projection")?.cursor).toBe("third"))
    expect(client.peek("projection")?.runs[0]?.state).toBe("running")
    expect(fake.calls.filter((c) => c.path.endsWith("/runs/r"))).toHaveLength(1)
    a.send(event({ ...change, id: "gap", previous: "absent" }))
    await vi.waitFor(() => expect(client.peek("projection")).toEqual(fresh))
    const streams = fake.calls.filter((c) => c.path.endsWith("/events"))
    expect(streams.map((c) => c.headers.get("Last-Event-ID"))).toEqual(["first", "fresh"])
    expect(streams.every((c) => c.headers.get("Authorization") === "Bearer test")).toBe(true)
    expect(streams.every((c) => c.path === "/v2/projects/p/events")).toBe(true)
    b.send(event({ ...change, previous: "fresh", authzVersion: "reduced" }))
    await rejected
    expect(client.peek("projection")).toBeUndefined()
    expect(expired).toHaveBeenCalledOnce()
    expect(statuses.at(-1)).toBe("revoked")
  })
  it("reloads expired cursors and uses cookie-only auth for team browser sessions", async () => {
    vi.stubGlobal("location", { origin: "https://team.invalid" })
    let generation = 0
    const events = stream()
    const fake = server(({ path }) => {
      if (path.endsWith("projection")) return ok({ ...view, cursor: String(++generation) })
      if (path.endsWith("/jobs")) return ok({ items: [] })
      return generation === 1 ? problem(410, "cursor_expired") : events.response
    })
    const client = new SandboxClient("", { session: true, projectId: "p", fetch: fake.fetch })
    const controller = new AbortController()
    const watch = client.watchProject({ signal: controller.signal })
    await vi.waitFor(() => expect(client.peek("projection")?.cursor).toBe("2"))
    await client.jobs()
    expect(fake.calls.at(-1)?.headers.get("X-Sandbox-Project")).toBe("p")
    expect(
      fake.calls.every((c) => c.init.credentials === "same-origin" && !c.headers.has("Authorization")),
    ).toBe(true)
    controller.abort()
    await watch
    client.close()
  })
  it("polls only visible active runs during fallback and stops fallback once connected", async () => {
    vi.useFakeTimers()
    const events = stream()
    let connects = 0
    const fake = server(({ path }) => {
      if (path.endsWith("/projection")) return ok({ ...view, runs: [run, { ...run, runId: "hidden" }] })
      if (path.endsWith("/events?poll=1")) return problem(404, "not_found")
      if (path.endsWith("/events"))
        return ++connects === 1 ? problem(503, "unavailable") : events.response
      return ok({ ...run, revision: change.revision, state: "assigned" })
    })
    const client = new SandboxClient("test", { fetch: fake.fetch, projectId: "p" })
    const statuses: ProjectStatus[] = []
    const watch = client.watchProject({ visibleRunIds: () => ["r"], onStatus: (s) => statuses.push(s) })
    await vi.advanceTimersByTimeAsync(1000)
    expect(statuses).toEqual(["syncing", "polling", "live"])
    expect(client.peek("projection")?.runs[0]?.state).toBe("assigned")
    await vi.advanceTimersByTimeAsync(10000)
    expect(fake.calls.filter((c) => c.path.includes("/runs/")).map((c) => c.path)).toEqual([
      "/v2/projects/p/runs/r",
    ])
    client.close()
    await watch
  })
  it("uses a bounded event page through a streaming proxy and drops the snapshot on an unauthorized reset", async () => {
    vi.useFakeTimers()
    const events = stream()
    let connected = false
    const fake = server(({ path }) => {
      if (path.endsWith("/projection")) return ok(view)
      if (path.endsWith("/events?poll=1")) {
        return ok({
          items: [{ ...change, entity: "node", resourceId: "n", kind: "removed" }],
          cursor: "second",
          more: false,
        })
      }
      if (connected) return events.response
      connected = true
      return problem(503, "proxy")
    })
    const client = new SandboxClient("test", { fetch: fake.fetch, projectId: "p" })
    const watch = client.watchProject()
    const denied = expect(watch).rejects.toMatchObject({ status: 403 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.peek("projection")?.nodes).toEqual([])
    expect(fake.calls.at(-1)?.headers.get("Last-Event-ID")).toBe("second")
    events.send('event: reset\ndata: {"code":"unauthorized"}\n\n')
    await denied
    expect(client.peek("projection")).toBeUndefined()
    expect(fake.calls).toHaveLength(4)
  })
  it("discards cross-project data", async () => {
    const fake = server(() => ok({ ...view, projectId: "other", runs: [] }))
    const client = new SandboxClient("test", { fetch: fake.fetch, projectId: "p" })
    await expect(client.read("projection")).rejects.toMatchObject({ code: "scope_changed" })
    expect(client.peek("projection")).toBeUndefined()
  })
})

describe("PTY session", () => {
  it("keeps credentials private, serializes input and resize, and advances only rendered data", async () => {
    const feed = stream("application/x-ndjson")
    const painted = deferred<void>()
    const bytes: number[] = []
    const seen: number[] = []
    let blocked = true
    const fake = server(
      (call) => {
        if (call.path.endsWith("/pty-sessions"))
          return ok({ sessionId: "pty", ticket: "ticket", expiresAt: "2099-01-01T00:00:00Z" }, 201, "op")
        if (call.path.endsWith("/stream")) return feed.response
        const seq = (call.data as { seq: number }).seq
        seen.push(seq)
        if (blocked) {
          blocked = false
          return problem(429, "busy")
        }
        return ok({ accepted: true, seq })
      },
      { ...info, features: ["pty"] },
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    feed.frame({ type: "ready", control: "lease", cursor: 0 })
    const pty = await client.openPty(job.id, {
      cols: 80,
      rows: 24,
      onData(value) {
        bytes.push(...value)
        return painted.promise
      },
    })
    feed.frame({ type: "data", data: "AP+A", cursor: 3, truncated: false })
    await vi.waitFor(() => expect(bytes).toEqual([0, 255, 128]))
    expect(pty.cursor).toBe(0)
    painted.resolve()
    await expect(pty.input("x")).rejects.toMatchObject({ status: 429 })
    await Promise.all([pty.resize(90, 40), pty.input("中")])
    expect(seen).toEqual([1, 1, 2])
    expect(fake.calls.at(-1)?.data).toEqual({ seq: 2, type: "input", data: "5Lit", control: "lease" })
    expect(fake.calls.slice(2).every((c) => !c.headers.has("Idempotency-Key"))).toBe(true)
    expect(fake.calls.every((c) => !c.path.includes("lease") && !c.path.includes("ticket"))).toBe(true)
    feed.frame({ type: "closed", reason: "exit", cursor: 3 })
    expect(await pty.closed).toEqual({ reason: "exit", cursor: 3 })
    expect(pty.cursor).toBe(3)
    client.close()
  })
  it("fences outstanding controls after lost input and never automatically resubmits", async () => {
    const feed = stream("application/x-ndjson")
    const fake = server(
      ({ path }) => {
        if (path.endsWith("/pty-sessions"))
          return ok({ sessionId: "pty", ticket: "ticket", expiresAt: "2099-01-01T00:00:00Z" }, 201, "op")
        if (path.endsWith("/stream")) return feed.response
        throw new Error("disconnected")
      },
      { ...info, features: ["pty"] },
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    feed.frame({ type: "ready", control: "private", cursor: 42 })
    const pty = await client.openPty(job.id, { cols: 80, rows: 24, cursor: 42, onData: () => {} })
    const results = await Promise.allSettled([pty.input("one"), pty.input("two")])
    expect(results.map((x) => x.status)).toEqual(["rejected", "rejected"])
    expect(fake.calls.filter((c) => c.path.endsWith("control"))).toHaveLength(1)
    expect((await pty.closed).cursor).toBe(42)
    client.close()
  })
})

it("bounds the live list and advances a subscribed older row without duplicate page reads", async () => {
  const a = stream()
  const runs = Array.from({ length: 100 }, (_, n) => ({ ...run, runId: `job${n}` }))
  const { fetch, calls } = server((req) => {
    if (req.path.endsWith("/projection")) return ok({ ...view, runs, nextRunCursor: "job99" })
    if (req.path.endsWith("/events")) return a.response
    if (req.path.includes("?limit=")) return ok({ items: [run] })
    if (req.path.endsWith("/runs/new")) return ok({ ...run, runId: "new", revision: "1" })
    return ok({ ...run, revision: change.revision, reason: "project_concurrency" })
  })
  const client = new SandboxClient("test", { projectId: "p", fetch })
  const ac = new AbortController()
  const live = vi.fn()
  const watch = client.watchProject({ onStatus: live, signal: ac.signal })
  try {
    await vi.waitFor(() => expect(live).toHaveBeenCalledWith("live"))
    const page = ["runPage", "job99"] as const
    client.subscribe(page, vi.fn(), ac.signal)
    await Promise.all([client.read(page), client.read(page)])
    a.send(
      event(change) +
        event({ ...change, id: "third", previous: "second", revision: "1", resourceId: "new" }),
    )
    await vi.waitFor(() => expect(client.peek("projection")?.cursor).toBe("third"))
    const fresh = client.peek("projection")
    expect(fresh?.runs).toHaveLength(100)
    expect(fresh?.runs[0]?.runId).toBe("new")
    expect(fresh?.runs.at(-1)?.runId).toBe("job98")
    expect(fresh?.nextRunCursor).toBe("job98")
    expect(client.peek(page)?.items[0]).toMatchObject({ runId: "r", reason: "project_concurrency" })
    expect(calls.filter((c) => c.path.includes("?limit="))).toHaveLength(1)
  } finally {
    ac.abort()
    await watch
    client.close()
  }
})
