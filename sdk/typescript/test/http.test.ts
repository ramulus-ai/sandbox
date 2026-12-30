// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  APIError,
  pairDevice,
  parseCommand,
  SandboxClient,
  TerminalDecoder,
  Unconfirmed,
} from "../src/index.js"
import { binary, fixture, info, job, ok, problem, server, volume } from "./fixtures.js"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
describe("transport", () => {
  it("requires secure same-origin browser requests and rejects route escapes", async () => {
    for (const baseUrl of [
      "http://remote.invalid",
      "http://127.example",
      "https://user@example.invalid",
      "file:///v1",
      "http://localhost/?q",
    ])
      expect(() => new SandboxClient("example", { baseUrl })).toThrow()
    vi.stubGlobal("location", { origin: "https://trusted.invalid" })
    expect(() => new SandboxClient("test", { baseUrl: "https://other.invalid" })).toThrow()
    const fake = server(() => ok({ items: [] }))
    const client = new SandboxClient("test", { fetch: fake.fetch })
    await client.jobs()
    const first = fake.calls[0]
    expect(first?.headers.get("authorization")).toBe("Bearer test")
    expect(first?.headers.has("x-sandbox-project")).toBe(false)
    expect(first?.init).toMatchObject({
      redirect: "error",
      credentials: "omit",
      mode: "same-origin",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    })
    for (const input of ["..", "a/b", "a?b", "#", "\\"])
      await expect(client.job(input)).rejects.toThrow()
    expect(fake.calls).toHaveLength(1)
    client.close()
  })
  it("uses anonymous, cancellable pairing at two-second intervals, never exposing verifier in the URL", async () => {
    vi.useFakeTimers()
    const expiresAt = new Date(Date.now() + 300000).toISOString()
    const responses = [
      ok({ code: "DEADBEEF", verifier: "private", expiresAt }, 201),
      ok({ pending: true }, 202),
      ok({ token: "device" }),
    ]
    const fake = server(() => responses.shift() ?? problem(410, "pairing_expired"))
    const display = vi.fn()
    const result = pairDevice(new AbortController().signal, display, { fetch: fake.fetch })
    await vi.advanceTimersByTimeAsync(1999)
    expect(display).toHaveBeenCalledWith("DEADBEEF", expiresAt)
    expect(fake.calls.length).toBe(1)
    await vi.advanceTimersByTimeAsync(2001)
    expect(await result).toBe("device")
    for (const call of fake.calls) {
      expect(call.headers.has("Authorization")).toBe(false)
      expect(call.headers.has("Idempotency-Key")).toBe(false)
      expect(call.path).not.toContain("private")
      expect(call.init.credentials).toBe("omit")
      expect(call.method).toBe("POST")
      expect(call.data).toEqual(call.path.endsWith("/start") ? {} : { verifier: "private" })
    }
    const controller = new AbortController()
    controller.abort()
    await expect(pairDevice(controller.signal, display, { fetch: fake.fetch })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(fake.calls).toHaveLength(3)
  })
  it("stops expired challenges before polling", async () => {
    vi.useFakeTimers()
    const fake = server(() =>
      ok(
        { code: "DEADBEEF", verifier: "private", expiresAt: new Date(Date.now() + 1000).toISOString() },
        201,
      ),
    )
    const expired = expect(
      pairDevice(new AbortController().signal, () => {}, { fetch: fake.fetch }),
    ).rejects.toMatchObject({ status: 410 })
    await vi.advanceTimersByTimeAsync(1000)
    await expired
    expect(fake.calls).toHaveLength(1)
  })
  it("handles raw uploads and rejects truncated downloads and suspicious IDs", async () => {
    const path = "src/文档 #1?.txt"
    const fake = server((call) =>
      call.method === "PUT"
        ? ok({ path, size: (call.data as Blob).size }, 200, "op_file")
        : binary(new Blob(["partial"]), { "Content-Length": "12" }),
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    for (const { size, allowed } of fixture.uploads) {
      const file = new Blob([new Uint8Array(size)])
      if (allowed) expect(await client.upload("v", path, file)).toEqual({ path, size })
      else expect(() => client.upload("v", path, file)).toThrow(RangeError)
    }
    expect(fake.calls.at(-1)?.path).toBe(`/v1/volumes/v/file?path=${encodeURIComponent(path)}`)
    expect(fake.calls.at(-1)?.headers.get("Content-Type")).toBe("application/octet-stream")
    await expect(client.download("v", path)).rejects.toMatchObject({ code: "incomplete_download" })
    await expect(client.download("v", "../unsafe")).rejects.toThrow()
    expect(fake.calls.length).toBe(4)
    client.close()
  })
  it("bounds lease retries to file GETs and retains the exact revision", async () => {
    vi.useFakeTimers()
    const counts = new Map<string, number>()
    const fake = server(
      ({ method, path }) => {
        const count = 1 + (counts.get(path) ?? 0)
        counts.set(path, count)
        if (method !== "GET" || count < 3 || path.endsWith("blocked")) return problem(409, "busy")
        if (path.endsWith("/files")) return ok({ items: [] })
        return binary(new Blob(["content"]), { ETag: '"revision"' })
      },
      { ...info, features: ["file-revisions"] },
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const batch = Promise.all([
      client.files("v"),
      client.files("v"),
      client.download("v", "f"),
      client.readFile("v", "f"),
    ])
    await vi.advanceTimersByTimeAsync(79)
    expect([...counts.values()]).toEqual([1, 1, 1])
    await vi.advanceTimersByTimeAsync(240)
    expect([...counts.values()]).toEqual([2, 2, 2])
    await vi.advanceTimersByTimeAsync(1)
    const [rows, duplicate, blob, revision] = await batch
    expect(rows).toBe(duplicate)
    expect(await blob.text()).toBe("content")
    expect(revision.etag).toBe('"revision"')
    expect([...counts.values()]).toEqual([3, 3, 3])
    const failed = expect(client.download("v", "blocked")).rejects.toMatchObject({ code: "busy" })
    await vi.advanceTimersByTimeAsync(1000)
    await failed
    expect(counts.get("/v1/volumes/v/file?path=blocked")).toBe(3)
    await expect(client.upload("v", "blocked", blob)).rejects.toMatchObject({ code: "busy" })
    expect(fake.calls.filter((v) => v.method === "PUT")).toHaveLength(1)
    client.close()
  })
  it("cancels a lease wait and never repeats a different error or a long Retry-After", async () => {
    vi.useFakeTimers()
    const fake = server(({ path }) => {
      const reply = problem(409, path.endsWith("other") ? "conflict" : "busy")
      if (path.endsWith("later")) reply.headers.set("Retry-After", "10")
      return reply
    })
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const cancel = new AbortController()
    const read = client.download("v", "file", { signal: cancel.signal })
    await vi.advanceTimersByTimeAsync(10)
    cancel.abort()
    await expect(read).rejects.toMatchObject({ name: "AbortError" })
    await expect(client.download("v", "other")).rejects.toMatchObject({ code: "conflict" })
    await expect(client.download("v", "later")).rejects.toMatchObject({ code: "busy" })
    const closing = client.download("v", "close")
    await vi.advanceTimersByTimeAsync(10)
    client.close()
    await expect(closing).rejects.toBeDefined()
    await vi.advanceTimersByTimeAsync(500)
    expect(fake.calls).toHaveLength(4)
  })
  it("keeps the original path and ETag on conditional saves and never downgrades a conflict", async () => {
    const blob = new Blob(["data"])
    const fake = server(
      (call) => {
        if (call.method === "GET") return binary(blob, { ETag: '"a"' })
        if (call.headers.has("If-Match")) return problem(412, "precondition_failed", "op_conflict")
        return Response.json(
          { path: "new", size: 4, etag: '"b"' },
          { headers: { ETag: '"b"', "X-Operation-Id": "op" } },
        )
      },
      { ...info, features: ["file-revisions"] },
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const revision = await client.readFile("v", "original")
    expect(await revision.blob.text()).toBe("data")
    await expect(client.writeFile("v", "original", blob, revision.etag)).rejects.toMatchObject({
      status: 412,
      code: "precondition_failed",
    })
    expect((await client.writeFile("v", "new", blob, null)).etag).toBe('"b"')
    expect(fake.calls[2]?.headers.get("If-Match")).toBe('"a"')
    expect(fake.calls[3]?.headers.get("If-None-Match")).toBe("*")
    expect(fake.calls.slice(1).every((c) => c.path.includes("/file-revision?"))).toBe(true)
    expect(() => client.writeFile("v", "new", blob, "*")).toThrow()
    client.close()
    const old = server(() => ok({}))
    const legacy = new SandboxClient("test", { fetch: old.fetch })
    await expect(legacy.writeFile("v", "new", blob, null)).rejects.toMatchObject({ code: "unsupported" })
    await expect(legacy.templates()).rejects.toMatchObject({ code: "unsupported" })
    expect(old.calls).toHaveLength(1)
    legacy.close()
  })
  it("forwards the approved template ID and version with no extra request fields", async () => {
    const template = {
      id: "app",
      version: "1",
      name: "Application",
      image: "local",
      workdir: ".",
      lockFile: "lock",
      packageManager: "pnpm",
      excluded: ["node_modules"],
    }
    const fake = server(
      ({ method }) =>
        method === "GET"
          ? ok({ items: [template] })
          : ok({ ...job, templateId: "app", templateVersion: "1", volumeId: "v" }, 202, job.operationId),
      { ...info, features: ["templates"] },
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    expect(await client.templates()).toEqual([template])
    const intent = { templateId: "app", version: "1", volumeId: "v" }
    expect((await client.runTemplate(intent)).templateVersion).toBe("1")
    expect(fake.calls[2]).toMatchObject({ path: "/v1/template-runs", data: intent })
    const invalid = { ...intent, command: ["ignored"] }
    expect(() => client.runTemplate(invalid)).toThrow()
    client.close()
  })
  it("requires explicit template fetch support and binds the approved digest to the receipt", async () => {
    const intent = { templateId: "app", version: "1", volumeId: "v", inputSHA256: "a".repeat(64) }
    const response = () => ok({ ...job, ...intent, templateVersion: "1" }, 202, job.operationId)
    const old = server(response, { ...info, features: ["templates"] })
    const legacy = new SandboxClient("test", { fetch: old.fetch })
    await expect(legacy.runTemplate(intent)).rejects.toMatchObject({ code: "unsupported" })
    expect(old.calls).toHaveLength(1)
    legacy.close()
    const fake = server(response, { ...info, features: ["templates", "template-fetch"] })
    const client = new SandboxClient("test", { fetch: fake.fetch })
    expect((await client.runTemplate(intent)).inputSHA256).toBe(intent.inputSHA256)
    expect(fake.calls[1]).toMatchObject({ path: "/v1/template-runs", data: intent })
    expect(() => client.runTemplate({ ...intent, inputSHA256: "wrong" })).toThrow()
    expect(() =>
      client.runTemplate({ ...intent, url: "https://example.com" } as typeof intent),
    ).toThrow()
    client.close()
  })
  it("round-trips snapshot creation, separate deletion and encrypted exports as opaque attachments", async () => {
    const snapshot = { id: "s", volumeId: "v", automatic: false, createdAt: volume.createdAt }
    const blob = new Blob([new Uint8Array([0, 255, 42])])
    const replies = [
      ok(snapshot, 201, "op1"),
      ok({ items: [snapshot] }),
      ok({ ...volume, id: "copy" }, 201, "op2"),
      binary(blob),
      ok({ ...volume, id: "import" }, 201, "op3"),
      ok({ deleted: true, id: "s" }, 200, "op4"),
      ok({ deleted: true, id: "v" }, 200, "op5"),
    ]
    const fake = server(() => replies.shift() ?? problem(404, "not_found"))
    const client = new SandboxClient("test", { fetch: fake.fetch })
    expect(await client.backup("v")).toEqual(snapshot)
    expect(await client.snapshots()).toEqual([snapshot])
    expect((await client.restore("s", "copy")).id).toBe("copy")
    const download = await client.exportVolume("v")
    expect(await download.arrayBuffer()).toEqual(await blob.arrayBuffer())
    expect((await client.importVolume("移入", download)).id).toBe("import")
    await client.removeSnapshot("s")
    await client.removeVolume("v")
    expect(fake.calls.slice(-2).map((c) => c.data)).toEqual([{ confirm: "s" }, { confirm: "v" }])
    expect(replies.length).toBe(0)
    client.close()
  })
  it("matches literal argv and decodes split UTF-8 and truncation without forging a cursor", () => {
    expect(parseCommand("tool \"a b\" '' \\$x *")).toEqual(["tool", "a b", "", "$x", "*"])
    expect(() => parseCommand('"unterminated')).toThrow()
    const decoder = new TerminalDecoder()
    const frame = {
      cursor: 2,
      data: Buffer.from("中文").subarray(0, 2).toString("base64"),
      truncated: false,
      closed: false,
    }
    expect(decoder.append(frame)).toBe("")
    expect(
      decoder.append({ ...frame, cursor: 6, data: Buffer.from("中文").subarray(2).toString("base64") }),
    ).toBe("中文")
    expect(() => decoder.append({ ...frame, cursor: 7 })).toThrow(APIError)
    expect(decoder.cursor).toBe(6)
    expect(decoder.append({ ...frame, cursor: 90, data: "ZW5k", closed: true, truncated: true })).toBe(
      "end",
    )
  })
  it("requires an advertised isolated loopback preview and withholds grants from JSON", async () => {
    const grant = {
      url: "http://127.0.0.2:7461/preview_a",
      port: 3000,
      ticket: "private",
      expiresAt: "2099-01-01T00:00:00Z",
      previewId: "preview_a",
    }
    const fake = server(
      (call) =>
        call.path.endsWith("revoke") ? ok({ revoked: true }, 200, "op2") : ok(grant, 201, "op1"),
      { ...info, features: ["preview"], previewPorts: [3000] },
    )
    const client = new SandboxClient("test", { fetch: fake.fetch })
    const result = await client.preview(job.id, 3000)
    expect(result.ticket).toBe("private")
    expect(JSON.stringify(result)).not.toContain("private")
    await client.revokePreview(job.id, result.previewId)
    await expect(client.preview(job.id, 3001)).rejects.toMatchObject({ code: "port_not_allowed" })
    grant.url = "http://127.0.0.1:7460/preview_a"
    await expect(client.preview(job.id, 3000)).rejects.toBeInstanceOf(Unconfirmed)
    client.close()
  })
})
