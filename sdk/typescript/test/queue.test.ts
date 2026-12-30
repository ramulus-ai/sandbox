// SPDX-License-Identifier: Apache-2.0

import { expect, test, vi } from "vitest"
import { SandboxClient, Unconfirmed } from "../src/index.js"
import { info, ok, problem, server } from "./fixtures.js"

const profile = {
  ...info,
  projectId: "p",
  features: ["projects", "queue"],
  runnerReady: false,
  admin: false,
}
const run = {
  projectId: "p",
  runId: "r",
  operationId: "submit",
  state: "queued",
  createdAt: "2026-04-01T00:00:00Z",
  deadline: "2026-04-01T00:01:00Z",
  revision: "9007199254740993",
  cleanup: false,
}
const grant = {
  projectId: "p",
  organizationId: "o",
  name: "sandbox",
  revision: "1",
  authzVersion: "rev",
  roles: [],
  permissions: ["runs:read", "runs:submit", "runs:cancel"],
  volumeIds: [],
  backupIds: [],
}

test("queue discovery and typed admission keep project, idempotency and exact cancellation revision", async () => {
  const { fetch, calls } = server((req) => {
    if (req.path === "/v2/projects?cursor=prior") return ok({ items: [grant] })
    if (req.path === "/v2/projects/p/runs") return ok(run, 202, "submit")
    if (req.path === "/v2/projects/p/runs/r") return ok(run)
    if (req.path === "/v2/projects/p/runs/r/cancel")
      return ok({ ...run, state: "canceled", operationId: "cancel" }, 202, "cancel")
    return problem(404, "not_found")
  }, profile)
  const client = new SandboxClient("test", { fetch, projectId: "p" })
  const intent = { command: ["true"], queueSeconds: 30 }
  expect((await client.queue.projects({ cursor: "prior" })).items).toEqual([grant])
  expect(await client.queue.submit(intent, { key: "submit_001" })).toEqual(run)
  expect(await client.queue.get("r")).toEqual(run)
  expect((await client.queue.cancel("r", run.revision, { key: "cancel_001" })).operationId).toBe(
    "cancel",
  )
  const writes = calls.filter((c) => c.method === "POST")
  expect(
    writes.map((c) => [c.path, c.headers.get("Idempotency-Key"), c.headers.get("If-Match"), c.data]),
  ).toEqual([
    ["/v2/projects/p/runs", "submit_001", null, intent],
    ["/v2/projects/p/runs/r/cancel", "cancel_001", '"9007199254740993"', {}],
  ])
  client.close()
})

test("project queue rejects unbound requests, invalid keys and service mismatches before dispatch", async () => {
  const { fetch, calls } = server(() => ok(run), { ...profile, features: ["projects"] })
  const unbound = new SandboxClient("test", { fetch })
  const client = new SandboxClient("test", { fetch, projectId: "p" })
  expect(() => unbound.queue.submit({ command: ["true"] })).toThrow()
  expect(() => client.queue.cancel("r", "01")).toThrow()
  expect(() => client.queue.submit({ command: ["true"], queueSeconds: 0 })).toThrow()
  expect(() => client.queue.submit({ command: ["true"], queueSeconds: 86401 })).toThrow()
  await expect(client.queue.submit({ command: ["true"] }, { key: "short" })).rejects.toThrow()
  await expect(client.queue.submit({ command: ["true"] })).rejects.toMatchObject({ status: 501 })
  expect(calls.map((c) => c.path)).toEqual(["/v1/info"])
  unbound.close()
  client.close()
})

test("queue reads protect project and run identity, an inconsistent write is unconfirmed", async () => {
  const { fetch, calls } = server((req) => {
    if (req.path.endsWith("/usage"))
      return ok({
        projectId: "other",
        reservedMicros: 0,
        spentMicros: 1,
        hardLimitMicros: 123,
        softLimitMicros: 100,
        warning: false,
        blocked: false,
        unknown: 0,
      })
    if (req.method === "GET") return ok({ ...run, runId: "other" })
    return ok({ ...run, projectId: "other" }, 202, "submit")
  }, profile)
  const client = new SandboxClient("test", { fetch, projectId: "p" })
  await expect(client.queue.usage()).rejects.toMatchObject({ code: "unexpected_id" })
  await expect(client.queue.get("r")).rejects.toMatchObject({ code: "unexpected_id" })
  await expect(client.queue.submit({ command: ["true"] })).rejects.toBeInstanceOf(Unconfirmed)
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(1)
  client.close()
})

test("lost team admission recovers the matching receipt without posting twice", async () => {
  const { fetch, calls } = server((req) => {
    if (req.method === "POST") throw new Error("dropped response")
    if (req.path === "/v1/operations/by-key/submit_002")
      return ok({
        id: "submit",
        resourceId: "r",
        action: "run.submit",
        state: "succeeded",
        createdAt: run.createdAt,
      })
    return ok(run)
  }, profile)
  const client = new SandboxClient("test", { fetch, projectId: "p" })
  const thrown = await client.queue.submit({ command: ["true"] }, { key: "submit_002" }).catch((e) => e)
  expect(thrown).toBeInstanceOf(Unconfirmed)
  const receipt = await client.recover(thrown, { timeoutMs: 1000 })
  expect(receipt).toMatchObject({ id: "submit", action: "run.submit", resourceId: "r" })
  expect(calls.at(-1)?.headers.get("X-Sandbox-Project")).toBe("p")
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(1)
  client.close()
})

test("session queue writes use CSRF, keep conflict receipts scoped and never retry a stale revision", async ({
  onTestFinished,
}) => {
  vi.stubGlobal("location", { origin: "https://team.invalid" })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const tracked: string[] = []
  const { fetch, calls } = server(() => problem(412, "revision_mismatch"), {
    ...profile,
    authzVersion: "revision1",
  })
  const client = new SandboxClient("", {
    fetch,
    session: true,
    csrfToken: "test",
    projectId: "p",
    authzVersion: "revision1",
    track(phase, entry) {
      tracked.push([phase, entry.action, entry.projectId, entry.authzVersion].join("/"))
    },
  })
  await expect(client.queue.cancel("r", "1")).rejects.toMatchObject({
    status: 412,
    code: "revision_mismatch",
  })
  expect(calls.map((c) => c.method)).toEqual(["GET", "POST"])
  expect(calls[0]?.headers.get("X-Sandbox-Project")).toBe("p")
  expect(calls[1]?.headers.get("X-CSRF-Token")).toBe("test")
  expect(calls[1]?.headers.has("Authorization")).toBe(false)
  expect(calls[1]?.init.credentials).toBe("same-origin")
  expect(tracked).toEqual(["pending/run.cancel/p/revision1", "rejected/run.cancel/p/revision1"])
  client.close()
})

test("an authorization revision change stops the first queue mutation before admission", async () => {
  const { fetch, calls } = server(() => ok(run, 202, "submit"), { ...profile, authzVersion: "new" })
  const client = new SandboxClient("test", { fetch, projectId: "p", authzVersion: "old" })
  await expect(client.queue.submit({ command: ["true"] })).rejects.toMatchObject({
    code: "scope_changed",
  })
  expect(calls.map((c) => c.method)).toEqual(["GET"])
  client.close()
})

test("run history keeps cancellation hints and rejects non-advancing or foreign pages", async () => {
  let page: unknown = {
    items: [{ ...run, canCancel: false, reason: "no_available_nodes" }],
    nextCursor: "r",
  }
  const { fetch, calls } = server(() => ok(page), profile)
  const client = new SandboxClient("test", { fetch, projectId: "p" })
  expect(await client.queue.list({ cursor: "prior" })).toEqual(page)
  expect(calls.at(-1)?.path).toBe("/v2/projects/p/runs?limit=100&cursor=prior")
  for (const invalid of [
    { items: [{ ...run, projectId: "foreign" }] },
    { items: [run, run] },
    { items: [{ ...run, runId: "prior" }] },
    { items: [run], nextCursor: "wrong" },
    { items: [], nextCursor: "prior" },
  ]) {
    page = invalid
    await expect(client.queue.list({ cursor: "prior" })).rejects.toMatchObject({ code: "unexpected_id" })
  }
  client.close()
})
