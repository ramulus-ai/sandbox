// SPDX-License-Identifier: Apache-2.0

import { once } from "node:events"
import { createServer } from "node:http"
import { afterEach, describe, expect, it, vi } from "vitest"
import { APIError, admit, type Receipt, SandboxClient, Unconfirmed } from "../src/index.js"
import { credential, info, job, ok, operation, problem, server, volume } from "./fixtures.js"

afterEach(() => {
  vi.useRealTimers()
})

describe("admission and receipts", () => {
  it("recovers before and after admission with native fetch without replaying a job or following a redirect", async () => {
    const accepted = new Map<string, typeof operation>()
    let writes = 0,
      redirected = 0
    const app = createServer((request, response) => {
      const path = request.url ?? ""
      const send = (data: unknown, status = 200) => {
        response.writeHead(status, { "Content-Type": "application/json" })
        response.end(JSON.stringify(data))
      }
      if (path === "/v1/info") return send(info)
      if (path === "/v1/volumes") {
        response.writeHead(307, { Location: "/redirect" })
        response.end()
        return
      }
      if (path === "/redirect") {
        redirected++
        return send({ items: [] })
      }
      if (path === "/v1/jobs" && request.method === "POST") {
        writes++
        const key = String(request.headers["idempotency-key"])
        request.on("end", () => {
          if (key === "after-admission") accepted.set(key, operation)
          response.destroy()
        })
        request.resume()
        return
      }
      const receipt = accepted.get(path.split("/").at(-1) ?? "")
      if (receipt) return send(receipt)
      return send({ error: { code: "not_found", message: "missing" } }, 404)
    })
    app.listen(0, "127.0.0.1")
    await once(app, "listening")
    const address = app.address()
    if (!address || typeof address === "string") throw new Error("No local test port")
    const client = new SandboxClient("test", { baseUrl: `http://127.0.0.1:${address.port}` })
    try {
      for (const key of ["before-admission", "after-admission"]) {
        const result = await admit((opts) => client.run({ command: ["test"] }, opts), { key })
        expect(result).toEqual({ kind: "unknown", key })
        const resolved = await client.recover({ key }, { timeoutMs: 250 })
        expect(resolved).toEqual(accepted.get(key))
      }
      await expect(client.volumes()).rejects.toMatchObject({ code: "transport_error" })
      expect({ writes, redirected, count: accepted.size }).toEqual({
        writes: 2,
        redirected: 0,
        count: 1,
      })
    } finally {
      client.close()
      app.closeAllConnections()
      await new Promise<void>((resolve) => app.close(() => resolve()))
    }
  })
  it("prefers a known operation when a result cannot be decoded and only retries the original immutable input", async () => {
    const tracked: [string, Receipt][] = []
    let requests = 0
    const fake = server(({ method }) => {
      if (method === "GET") return ok(operation)
      if (++requests === 1) return ok({ partial: true }, 202, operation.id)
      return ok(job, 202, operation.id)
    })
    const client = new SandboxClient("test", {
      fetch: fake.fetch,
      track: (phase, entry) => tracked.push([phase, entry]),
    })
    const command = ["script", "initial"]
    const failure = await client.run({ command }).catch((e) => e)
    expect(failure).toBeInstanceOf(Unconfirmed)
    expect(failure.operationId).toBe(operation.id)
    expect(await client.recover(failure)).toEqual(operation)
    expect(fake.calls.at(-1)?.path).toBe(`/v1/operations/${operation.id}`)
    command[1] = "later"
    const other = new SandboxClient("other", { fetch: fake.fetch })
    await expect(other.retry(failure)).rejects.toMatchObject({ code: "replay_unavailable" })
    expect(await client.retry(failure)).toEqual(job)
    const posts = fake.calls.filter((c) => c.method === "POST")
    expect(posts[1]?.data).toEqual({ command: ["script", "initial"] })
    for (const call of posts) expect(call.headers.get("idempotency-key")).toBe(failure.key)
    await expect(client.retry(failure)).rejects.toBeInstanceOf(APIError)
    expect(tracked.map(([phase]) => phase)).toEqual(["pending", "unknown", "pending", "accepted"])
    expect(tracked[0]?.[1]).toMatchObject({ credentialId: "admin", key: failure.key, kind: "run" })
    expect(JSON.stringify(tracked)).not.toContain("initial")
    client.close()
    other.close()
  })
  it("keeps unknown and rejected outcomes separate and bounds backoff by deadline", async () => {
    vi.useFakeTimers()
    const replies = [
      problem(409, "pending"),
      problem(409, "unknown_outcome"),
      problem(503, "state_unavailable"),
      problem(408, "timeout"),
      new Response("oops", { status: 400 }),
      problem(409, "busy", "op_failed"),
      ok(volume, 201, "op1"),
    ]
    const fake = server(() => replies.shift() ?? problem(404, "not_found"))
    const client = new SandboxClient("test", { fetch: fake.fetch })
    for (let i = 0; i < 5; i++)
      expect((await admit((opts) => client.create("test", opts))).kind).toBe("unknown")
    expect(await admit((opts) => client.create("test", opts))).toEqual({
      kind: "rejected",
      status: 409,
      code: "busy",
      operationId: "op_failed",
    })
    expect(await admit((opts) => client.create("test", opts))).toEqual({
      kind: "accepted",
      operationId: "op1",
      value: volume,
    })
    const unresolved = client.recover({ key: "outstanding" })
    await vi.advanceTimersByTimeAsync(120000)
    expect(await unresolved).toBeUndefined()
    const lookups = fake.calls.filter((c) => c.path.endsWith("outstanding"))
    expect(lookups.length).toBeGreaterThan(8)
    expect(lookups.length).toBeLessThan(15)
    expect(lookups.every((c) => c.method === "GET")).toBe(true)
    client.close()
  })
  it("never replays terminal input or secret delivery and keeps the secret out of serializable values", async () => {
    const responses = [
      ok({ ...credential, token: "sensitive" }, 201, "op1"),
      ok(credential, 201, "op2"),
      ok({ ...credential, token: "never-expose" }, 201, "op3"),
      problem(409, "token_already_issued", "op1"),
    ]
    const fake = server(() => {
      const response = responses.shift()
      if (response) return response
      throw new TypeError("disconnect")
    })
    const receipts: Receipt[] = []
    const client = new SandboxClient("test", {
      fetch: fake.fetch,
      track: (_, entry) => receipts.push(entry),
    })
    const issued = await client.issue("device", 60)
    expect(issued.token).toBe("sensitive")
    expect(JSON.stringify(issued)).not.toContain("sensitive")
    const lost = await client.issue("device", 60).catch((e) => e)
    expect(lost.operationId).toBe("op2")
    await expect(client.retry(lost)).rejects.toMatchObject({ code: "replay_unavailable" })
    expect(await client.approve("1234ABCD", "device", 3600)).not.toHaveProperty("token")
    await expect(client.issue("device", 60)).rejects.toMatchObject({ code: "token_already_issued" })
    const input = await client.writeTerminal(job.id, "sensitive").catch((e) => e)
    expect(input).toBeInstanceOf(Unconfirmed)
    await expect(client.retry(input)).rejects.toMatchObject({ code: "replay_unavailable" })
    expect(JSON.stringify(receipts)).not.toContain("sensitive")
    expect(fake.calls.filter((c) => c.path.endsWith("/terminal"))).toHaveLength(1)
    client.close()
  })
  it("observes Retry-After without issuing a second mutation", async () => {
    const fake = server(() =>
      Response.json(
        { error: { code: "concurrency_limit", message: "wait" } },
        { status: 429, headers: { "Retry-After": "4" } },
      ),
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    await expect(client.run({ command: ["echo"] })).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 4000,
    })
    expect(fake.calls).toHaveLength(2)
    client.close()
  })
})

it("keeps a pending key on write timeout and discards the tardy response", async () => {
  vi.useFakeTimers()
  let complete!: (reply: Response) => void
  const fake = server(
    () =>
      new Promise<Response>((resolve) => {
        complete = resolve
      }),
  )
  const phases: string[] = []
  const client = new SandboxClient("test", {
    fetch: fake.fetch,
    track: (phase, entry) => phases.push(`${phase}-${entry.action}`),
  })
  const result = admit((opts) => client.jobs.start({ command: ["echo"] }, opts))
  await vi.advanceTimersByTimeAsync(120000)
  expect(await result).toMatchObject({ kind: "unknown" })
  complete(ok(job, 202, operation.id))
  await vi.advanceTimersByTimeAsync(1)
  expect(phases).toEqual(["pending-job.start", "unknown-job.start"])
  expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(1)
  client.close()
})

it("uses the id in an unknown admission result and rejects receipts from another scope", async () => {
  const fake = server(({ method }) =>
    method === "POST" ? problem(409, "pending", operation.id) : ok(operation),
  )
  const client = new SandboxClient("test", { fetch: fake.fetch })
  const result = await admit((opts) => client.run({ command: ["echo"] }, opts))
  if (result.kind !== "unknown") throw new Error("Expected unknown outcome")
  expect(await client.recover(result)).toEqual(operation)
  expect(fake.calls.at(-1)?.path).toBe(`/v1/operations/${operation.id}`)
  await expect(
    client.recover({ kind: "run", key: result.key, origin: client.origin, credentialId: "another" }),
  ).rejects.toMatchObject({ code: "scope_changed" })
  expect(fake.calls.length).toBe(3)
  client.close()
})
