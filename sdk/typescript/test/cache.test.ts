// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest"
import { SandboxClient } from "../src/index.js"
import { deferred, fixture, info, job, ok, problem, server, volume } from "./fixtures.js"

afterEach(() => {
  vi.useRealTimers()
})
describe("session projections", () => {
  it("checks device access with an uncached bodyless HEAD and retires the session on denial", async () => {
    const expired = vi.fn()
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (init?.method === "GET") return ok(volume)
      expect(new URL(String(input)).pathname).toBe("/v1/info")
      expect(init?.method).toBe("HEAD")
      expect(init?.body).toBeUndefined()
      expect(init?.cache).toBe("no-store")
      expect(init?.credentials).toBe("omit")
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer device")
      expect(new Headers(init?.headers).has("Content-Type")).toBe(false)
      return new Response(null, { status: allowed ? 200 : 401 })
    }
    let allowed = true
    const client = new SandboxClient("device", { fetch, expired })
    await client.volume("v")
    await client.checkAccess()
    expect(client.peek(["volume", "v"])).toBeDefined()
    allowed = false
    await expect(client.checkAccess()).rejects.toMatchObject({ status: 401 })
    expect(expired).toHaveBeenCalledOnce()
    expect(client.peek(["volume", "v"])).toBeUndefined()
  })
  it("coalesces readers and retains shared work until both readers and both subscriptions leave", async () => {
    const pending = deferred<Response>()
    const fake = server(() => pending.promise)
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const key = ["job", job.id] as const
    const a = new AbortController(),
      b = new AbortController()
    const listener = vi.fn()
    const unmount = client.subscribe(key, listener)
    client.subscribe(key, listener, b.signal)
    const one = client.job(job.id, { signal: a.signal })
    const two = client.read(key, { signal: b.signal })
    await Promise.resolve()
    a.abort()
    await expect(one).rejects.toMatchObject({ name: "AbortError" })
    expect(fake.calls).toHaveLength(1)
    unmount()
    expect(fake.calls[0]?.signal.aborted).toBe(false)
    pending.resolve(ok(job))
    const value = await two
    expect(client.peek(key)).toBe(value)
    expect(await client.job(job.id)).toBe(value)
    b.abort()
    expect(fake.calls).toHaveLength(1)
    client.close()
  })
  it("aborts an abandoned in-flight GET and discards late results after invalidation", async () => {
    const pending = deferred<Response>()
    const fake = server(() => pending.promise)
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const abort = new AbortController()
    const first = client.volume("v", { signal: abort.signal })
    await Promise.resolve()
    abort.abort()
    await expect(first).rejects.toMatchObject({ name: "AbortError" })
    expect(fake.calls[0]?.signal.aborted).toBe(true)
    const second = client.volume("v")
    await Promise.resolve()
    client.invalidate(["volume", "v"])
    pending.resolve(ok(volume))
    await expect(second).rejects.toMatchObject({ name: "AbortError" })
    expect(client.peek(["volume", "v"])).toBeUndefined()
    client.close()
  })
  it("refreshes visible observed keys, preserves data references and expires idle details", async () => {
    vi.useFakeTimers()
    const fake = server(() => ok(volume))
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const key = ["volume", "v"] as const
    const view = await client.volume("v")
    const unmount = client.subscribe(key, () => {})
    await vi.advanceTimersByTimeAsync(14999)
    expect(fake.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fake.calls).toHaveLength(2)
    expect(client.peek(key)).toBe(view)
    client.setVisible(false)
    await vi.advanceTimersByTimeAsync(15000)
    expect(fake.calls).toHaveLength(2)
    client.setVisible(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(fake.calls).toHaveLength(3)
    unmount()
    await vi.advanceTimersByTimeAsync(300000)
    expect(client.peek(key)).toBeUndefined()
    client.close()
  })
  it("bounds cold entries and keeps the last confirmed timestamp while disconnected", async () => {
    const fake = server(({ path }) => ok({ ...volume, id: path.split("/").at(-1) }))
    const client = new SandboxClient("test", { fetch: fake.fetch })
    for (let i = 0; i <= 100; i++) await client.volume(`v${i}`)
    expect(client.peek(["volume", "v0"])).toBeUndefined()
    expect(client.peek(["volume", "v100"])).toBeDefined()
    client.close()
    let online = true
    const other = server(() => {
      if (!online) throw new TypeError()
      return ok({ items: [volume] })
    })
    const session = new SandboxClient("test", { fetch: other.fetch })
    const result = await session.volumes()
    const time = session.inspect("volumes").updatedAt
    online = false
    await expect(session.volumes({ force: true })).rejects.toMatchObject({ code: "transport_error" })
    expect(session.inspect("volumes")).toMatchObject({ stale: true, updatedAt: time, data: result })
    session.close()
  })
  it("clears revoked sessions before late replies and keeps different sessions separate", async () => {
    const late = deferred<Response>()
    const fake = server(({ path }) => (path === "/v1/jobs" ? late.promise : problem(401, "revoked")))
    const expired = vi.fn()
    const client = new SandboxClient("test", { fetch: fake.fetch, expired })
    const other = new SandboxClient("device", {
      fetch: server(() => ok({ items: [] }), { ...info, credentialId: "device" }).fetch,
    })
    await Promise.all([client.info(), other.info()])
    const pending = client.jobs().catch((e) => e)
    await expect(client.volumes()).rejects.toMatchObject({ status: 401 })
    late.resolve(ok({ items: [job] }))
    expect(await pending).toMatchObject({ status: 401 })
    expect(expired).toHaveBeenCalledOnce()
    expect(client.peek("info")).toBeUndefined()
    expect(client.peek("jobs")).toBeUndefined()
    expect(other.peek("info")?.credentialId).toBe("device")
    other.close()
  })
  it("denies actions on unknown states and retains the raw value", async () => {
    const fake = server(() => ok(fixture.futureVolume))
    const client = new SandboxClient("test", { fetch: fake.fetch })
    expect((await client.volume("v")).state).toBe("future")
    await expect(client.wake("v")).rejects.toMatchObject({ code: "unknown_state" })
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true)
    client.close()
  })
  it("does not turn a canceled wait into remote cancellation", async () => {
    const fake = server(({ method }) => (method === "GET" ? ok(job) : ok(job, 200, "cancel-op")))
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const controller = new AbortController()
    await expect(
      client.wait(job.id, { signal: controller.signal, update: () => controller.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(fake.calls).toHaveLength(1)
    expect((await client.cancel(job.id)).state).toBe("running")
    expect(fake.calls.at(-1)?.path).toBe(`/v1/jobs/${job.id}/cancel`)
    client.close()
  })
})

it("keeps an in-flight report read when the list observes cleanup first", async () => {
  const reply = deferred<Response>()
  const final = { ...job, cleanup: true, state: "succeeded", exitCode: 0 }
  let lists = 0
  const fake = server(({ path }) =>
    path === "/v1/jobs" ? ok({ items: [lists++ === 0 ? job : final] }) : reply.promise,
  )
  const client = new SandboxClient("test", { fetch: fake.fetch })
  await client.jobs()
  const report = client.jobs.wait(job.id)
  await client.jobs({ force: true })
  reply.resolve(ok({ ...final, stdout: "done" }))
  expect((await report).stdout).toBe("done")
  client.close()
})

it("drops the old projections when identity changes on revalidation", async () => {
  let signIn = 0
  const expired = vi.fn()
  const client = new SandboxClient("test", {
    expired,
    fetch: async (input) =>
      String(input).endsWith("/info")
        ? ok({ ...info, credentialId: signIn++ === 0 ? "first" : "next" })
        : ok({ items: [volume] }),
  })
  await client.info()
  await client.volumes()
  await expect(client.info({ force: true })).rejects.toMatchObject({ code: "scope_changed" })
  expect(expired).toHaveBeenCalledOnce()
  expect(client.peek("volumes")).toBeUndefined()
})
