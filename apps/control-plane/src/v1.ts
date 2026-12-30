// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import type { Context, Hono } from "hono"
import { z } from "zod"
import { authenticate, authorize, check, projectContext, type Scope } from "./access.ts"
import { audit } from "./audit.ts"
import { found, id, jsonBody, key, Problem, params, requireAccess } from "./common.ts"
import { transaction } from "./database.ts"
import type { Endpoints, Options } from "./http.ts"
import { https } from "./identity.ts"

export interface ProjectReader {
  origin: string
  token: string
}

// One dedicated, read-only compatibility source per project. No destinations,
// Authorization headers or redirects are accepted from the requesting client.
export function projectReaders(input: unknown, controlOrigin: string) {
  const entries = z
    .array(
      z.strictObject({ projectId: id, origin: z.string(), token: z.string().regex(/^[0-9a-f]{64}$/) }),
    )
    .parse(input)
  const readers = new Map<string, ProjectReader>()
  const origins = new Set([controlOrigin])
  for (const { projectId, origin, token } of entries) {
    if (https(origin).origin !== origin || origins.has(origin) || readers.has(projectId))
      throw new Error("Invalid project reader")
    origins.add(origin)
    readers.set(projectId, { origin, token })
  }
  return readers
}

const volume = z.object({
  id,
  name: z.string(),
  state: z.string(),
  createdAt: z.string(),
  dirtySince: z.string().optional(),
  lastBackupAt: z.string().optional(),
  deletePending: z.boolean().optional(),
})
const snapshot = z.object({ id, volumeId: id, createdAt: z.string(), automatic: z.boolean() })
const job = z.object({
  id,
  volumeId: z.string().optional(),
  state: z.enum(["running", "succeeded", "failed", "canceled", "timed_out", "interrupted", "recovery"]),
  createdAt: z.string(),
  finishedAt: z.string().optional(),
  cleanup: z.boolean(),
  operationId: z.string(),
  exitCode: z.number().optional(),
  image: z.string().optional(),
  network: z.string().optional(),
  cpus: z.number().optional(),
  memoryMB: z.number().optional(),
  timeoutSeconds: z.number().optional(),
  truncated: z.boolean().optional(),
})
const report = job.extend({ stdout: z.string().optional(), stderr: z.string().optional() })
const files = z.object({
  items: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative() })),
})
const allVolumes = (s: Scope) => s.roles.includes("viewer") || s.roles.includes("project-admin")
const metadata = (s: Scope, v: string) =>
  allVolumes(s) || s.volumeIds.includes(v) || s.backupIds.includes(v)

async function readJson(body: Response) {
  if (!body.body) throw new Problem(502, "invalid_node_reply")
  let bytes = 0
  const data: Uint8Array[] = []
  for await (const value of body.body) {
    bytes += value.byteLength
    if (bytes > 32 * 1024 * 1024) throw new Problem(502, "invalid_node_reply")
    data.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(data).toString("utf8")) as unknown
  } catch {
    throw new Problem(502, "invalid_node_reply")
  }
}

function filter(scope: Scope, path: string, target: string, data: unknown) {
  if (path === "volumes")
    return {
      items: z
        .object({ items: z.array(volume) })
        .parse(data)
        .items.filter((v) => metadata(scope, v.id)),
    }
  if (path === "snapshots")
    return {
      items: z
        .object({ items: z.array(snapshot) })
        .parse(data)
        .items.filter((s) => metadata(scope, s.volumeId)),
    }
  if (path === "jobs") {
    const items = z.object({ items: z.array(job).max(100) }).parse(data).items
    return {
      items: items
        .filter((j) => allVolumes(scope) || (!!j.volumeId && scope.volumeIds.includes(j.volumeId)))
        .map((summary) => ({ ...summary, stdout: "", stderr: "" })),
    }
  }
  if (path === "jobs/:id") {
    const j = report.parse(data)
    if (j.id !== target || !j.volumeId || !scope.volumeIds.includes(j.volumeId))
      throw new Problem(404, "not_found")
    return j
  }
  if (path.endsWith("/files")) return files.parse(data)
  const v = volume.parse(data)
  return found(v.id === target ? v : undefined)
}

async function external(c: Context, path: string, options: Options, identify: Endpoints["identify"]) {
  const request = c.req.raw
  const target = path.includes(":id") ? id.parse(c.req.param("id")) : ""
  const binary = path.endsWith("/file") || path.endsWith("/export")
  const loadScope = (initial = false) =>
    transaction(
      options.pool,
      async (db) => {
        const actor = initial
          ? await identify(db, request)
          : await authenticate(db, request, options.origin)
        const s = await authorize(db, actor, projectContext(request, actor))
        if (path.startsWith("jobs")) check(s, "runs:read")
        else check(s, "volumes:read")
        if (path.endsWith("/files") || path.endsWith("/file") || path === "jobs/:id") {
          check(s, "files:read")
          if (path !== "jobs/:id" && !s.volumeIds.includes(target)) throw new Problem(404, "not_found")
        } else if (path.endsWith("/export")) {
          check(s, "backups:export")
          if (!s.backupIds.includes(target)) throw new Problem(404, "not_found")
        } else if (target && !metadata(s, target)) throw new Problem(404, "not_found")
        return s
      },
      true,
    )
  const s = await loadScope(true)
  const reader = options.readers?.get(s.projectId)
  if (!reader) throw new Problem(503, "reader_unavailable")
  const url = new URL(`/v1/${path.replace(":id", target)}`, reader.origin)
  if (path.endsWith("/file")) {
    const { path: file } = z.strictObject({ path: z.string().min(1).max(4096) }).parse(params(request))
    url.searchParams.set("path", file)
  } else if (new URL(request.url).search) throw new Problem(400, "invalid_request")

  if (path.endsWith("/export")) {
    await transaction(options.pool, async (db) => {
      const actor = await authenticate(db, request, options.origin)
      const active = await authorize(db, actor, s.projectId, true)
      requireAccess(active.authzVersion === s.authzVersion && active.backupIds.includes(target))
      await audit(db, {
        organizationId: s.organizationId,
        projectId: s.projectId,
        actorId: actor.actorId,
        delegation: actor.credentialId,
        action: "volume.export",
        operationId: randomUUID(),
        resourceId: target,
        policyVersion: s.version,
        result: "accepted",
      })
    })
  }
  const stop = new AbortController()
  const signal = AbortSignal.any([
    request.signal,
    stop.signal,
    AbortSignal.timeout(binary ? 120000 : 10000),
    ...(options.shutdown ? [options.shutdown] : []),
  ])
  let checking: Promise<void> | undefined
  function recheck() {
    if (checking) return checking
    const deadline = setTimeout(() => stop.abort(), 3000)
    checking = loadScope()
      .then((scope) => {
        if (scope.authzVersion !== s.authzVersion) stop.abort()
      })
      .catch(() => stop.abort())
      .finally(() => {
        clearTimeout(deadline)
        checking = undefined
      })
    return checking
  }
  const timer = setInterval(() => void recheck(), 1000)
  const cleanup = () => {
    clearInterval(timer)
    stop.abort()
  }
  signal.addEventListener("abort", () => clearInterval(timer), { once: true })
  let streaming = false
  try {
    const upstream = await fetch(url, {
      headers: { Authorization: `Bearer ${reader.token}` },
      signal,
      redirect: "error",
    })
    if (upstream.status !== 200 || !upstream.body) {
      if (upstream.status === 404) throw new Problem(404, "not_found")
      if (upstream.status === 409) throw new Problem(409, "busy")
      throw new Problem(503, "reader_unavailable")
    }
    if (!binary) {
      const data = await readJson(upstream)
      await recheck()
      requireAccess(!signal.aborted)
      return Response.json(filter(s, path, target, data))
    }
    const source = upstream.body.getReader()
    streaming = true
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await source.read()
          if (chunk.done) {
            cleanup()
            controller.close()
          } else {
            signal.throwIfAborted()
            controller.enqueue(chunk.value)
          }
        } catch (error) {
          cleanup()
          controller.error(error)
        }
      },
      async cancel() {
        cleanup()
        await source.cancel()
      },
    })
    return new Response(body, {
      headers: { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment" },
    })
  } finally {
    if (!streaming) cleanup()
  }
}

export function compatibility(app: Hono, options: Options, api: Endpoints) {
  api.get("/v1/info", null, async ({ s, db }) => {
    const policy = await options.queue(db).policy(s.projectId)
    const features = ["projects"]
    if (s.permissions.includes("events:read")) features.push("events")
    if (policy && s.permissions.includes("runs:read")) features.push("queue")
    return {
      version: "v1",
      projectId: s.projectId,
      credentialId: s.actor.credentialId,
      authzVersion: s.authzVersion,
      admin: false,
      image: policy?.imageDigest ?? "",
      network: "none",
      isolation: policy?.isolation ?? "dedicated",
      runnerReady: false,
      features,
      backupConfigured: false,
      backupOnline: false,
      sourceUrl: options.sourceArchive ? "/source.tar.gz" : "",
      limits: {
        cpus: policy?.maxCpus ?? 1,
        memoryMB: policy?.maxMemoryMB ?? 512,
        timeoutSeconds: policy?.maxTimeoutSeconds ?? 300,
        concurrent: policy?.maxConcurrent ?? 0,
        outputBytes: 0,
        volumeBytes: 0,
        volumes: 0,
      },
    }
  })
  for (const path of [
    "volumes",
    "volumes/:id",
    "volumes/:id/files",
    "volumes/:id/file",
    "volumes/:id/export",
    "snapshots",
    "jobs",
    "jobs/:id",
  ]) {
    app.get(`/v1/${path}`, (c) => external(c, path, options, api.identify))
  }
  app.post("/v1/jobs", async (c) => {
    const request = c.req.raw
    const body = await jsonBody(request)
    await transaction(options.pool, async (db) => {
      const actor = await api.identify(db, request, true)
      const s = await authorize(db, actor, projectContext(request, actor), true)
      check(s, "runs:submit")
      key.parse(request.headers.get("idempotency-key"))
      const input = z
        .strictObject({
          volumeId: id.optional(),
          command: z.array(z.string()).min(1),
          cpus: z.number().optional(),
          memoryMB: z.number().optional(),
          timeoutSeconds: z.number().optional(),
        })
        .parse(body)
      if (input.volumeId) requireAccess(s.volumeIds.includes(input.volumeId))
    })
    // There is no immediate-execution guarantee on the durable queue.
    throw new Problem(429, "immediate_capacity_unavailable")
  })
}
