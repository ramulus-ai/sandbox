// SPDX-License-Identifier: Apache-2.0

import * as wire from "@sandbox/contracts"
import { Projections, type ResourceKey } from "./cache.js"
import { pairDevice } from "./pairing.js"
import { ProjectFeed, type WatchOptions } from "./project.js"
import { openPty, type PtyOptions } from "./pty.js"
import { ProjectQueue } from "./queue.js"
import {
  type Lookup,
  Receipts,
  type RecoveryOptions,
  type Tracker,
  type WriteOptions,
} from "./receipts.js"
import {
  APIError,
  type Connection,
  combine,
  decode,
  delay,
  type ReadOptions,
  type RequestOptions,
  segment,
  Transport,
  timeout,
  validate,
} from "./transport.js"

export interface ClientOptions extends Connection {
  track?: Tracker
  expired?: () => void
}
export interface WaitOptions extends RecoveryOptions {
  update?: (job: wire.Job) => void
}

export function isValidName(value: string) {
  return wire.nameSchema.safeParse(value).success
}
function named(name: string) {
  return JSON.stringify(validate(wire.namedRequest, { name }))
}
function confirm(id: string) {
  return JSON.stringify(validate(wire.deleteRequest, { confirm: id }))
}
function volumePath(id: string) {
  return `/v1/volumes/${segment(id)}`
}
function jobPath(id: string) {
  return `/v1/jobs/${segment(id)}`
}
function filePath(id: string, path: string, revision = false) {
  return (
    volumePath(id) +
    (revision ? "/file-revision" : "/file") +
    "?path=" +
    encodeURIComponent(validate(wire.filePath, path))
  )
}
function checkUpload(file: Blob) {
  if (!(file instanceof Blob)) throw new TypeError("Expected a Blob")
  if (file.size > wire.uploadLimit) throw new RangeError("File exceeds 16 MiB")
}
function requireFeature(info: wire.Info, feature: string) {
  if (!info.features.includes(feature)) throw new APIError(501, "unsupported")
}
function sameId<T extends { id: string }>(id: string, value: T) {
  if (id !== value.id) throw new APIError(502, "unexpected_id")
  return value
}

export class SandboxClient {
  readonly #http: Transport
  readonly #fetch: typeof globalThis.fetch
  readonly #cache: Projections
  readonly #receipts: Receipts
  readonly queue: ProjectQueue
  readonly #feed: ProjectFeed | undefined
  #identity: string | undefined
  #refreshingScope = false
  readonly #expired: (() => void) | undefined

  constructor(token: string, options: ClientOptions = {}) {
    if (!token && !options.session) throw new TypeError("Missing credential")
    this.#expired = options.expired
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#http = new Transport(token, options, (error) => {
      if (error.status === 401 || this.#feed?.active) {
        this.#close(error)
      } else {
        this.#receipts.clear()
        this.#cache.clear(error)
        if (!this.#refreshingScope) {
          this.#refreshingScope = true
          void this.info({ force: true })
            .catch(() => {})
            .finally(() => {
              this.#refreshingScope = false
            })
        }
      }
    })
    this.#cache = new Projections((key, signal) => this.#load(key, signal))
    this.#receipts = new Receipts(
      this.#http,
      (opts) => this.info(opts),
      (entry) => {
        this.invalidate("operations")
        this.invalidate(["byKey", entry.key])
        if (entry.id) this.invalidate(["operation", entry.id])
      },
      options.track,
    )
    this.queue = new ProjectQueue(this.#http, this.#receipts, () => this.invalidate("projection"))
    if (options.projectId)
      this.#feed = new ProjectFeed(this.#http, this.#cache, (error) => {
        this.#close(error)
      })
  }
  static pair = pairDevice
  static pairDevice = pairDevice
  pairDevice(signal: AbortSignal, display: (code: string, expiresAt: string) => void) {
    return pairDevice(combine(this.#http.signal, signal), display, {
      baseUrl: this.#http.root,
      fetch: this.#fetch,
    })
  }
  get origin() {
    return this.#http.root
  }

  #close(reason?: unknown) {
    if (this.#http.signal.aborted) return
    this.#http.close(reason)
    this.#receipts.clear()
    this.#identity = undefined
    this.#cache.clear(reason, true)
    if (reason instanceof APIError) this.#expired?.()
  }
  close() {
    this.#close()
  }
  setVisible(visible: boolean) {
    this.#cache.setVisible(visible)
  }
  subscribe(key: ResourceKey, listener: () => void, signal?: AbortSignal) {
    return this.#cache.subscribe(key, listener, signal)
  }
  peek<K extends ResourceKey>(key: K) {
    return this.#cache.peek(key)
  }
  inspect<K extends ResourceKey>(key: K) {
    return this.#cache.inspect(key)
  }
  read<K extends ResourceKey>(key: K, options?: ReadOptions) {
    return this.#cache.read(key, options)
  }
  invalidate(key: ResourceKey) {
    this.#cache.invalidate(key)
  }
  watchProject(options: WatchOptions = {}) {
    if (!this.#feed) return Promise.reject(new APIError(400, "project_required"))
    return this.#feed.watch(options)
  }

  async #load(key: ResourceKey, signal: AbortSignal) {
    const http = this.#http
    const options = { signal }
    switch (key) {
      case "info": {
        const info = await http.get("/v1/info", wire.infoSchema, options)
        signal.throwIfAborted()
        const identity = JSON.stringify([
          info.credentialId,
          info.admin,
          info.volumeId ?? "",
          info.projectId,
          info.authzVersion,
        ])
        if (
          (this.#identity && identity !== this.#identity) ||
          (info.projectId && info.projectId !== http.projectId) ||
          (info.authzVersion && http.authzVersion && info.authzVersion !== http.authzVersion)
        ) {
          const error = new APIError(403, "scope_changed")
          this.#close(error)
          throw error
        }
        this.#identity = identity
        return info
      }
      case "usage":
        return http.get("/v1/usage", wire.usageSchema, options)
      case "volumes":
        return (await http.get("/v1/volumes", wire.volumesSchema, options)).items
      case "jobs": {
        const jobs = (await http.get("/v1/jobs", wire.jobsSchema, options)).items
        const previous = this.peek("jobs")
        if (previous)
          for (const job of jobs) {
            const prior = previous.find((item) => item.id === job.id)
            if (prior && !prior.cleanup && job.cleanup) this.#settled(job, false)
          }
        return jobs
      }
      case "operations":
        return (await http.get("/v1/operations", wire.operationsSchema, options)).items
      case "credentials":
        return (await http.get("/v1/credentials", wire.credentialsSchema, options)).items
      case "snapshots":
        return (await http.get("/v1/snapshots", wire.snapshotsSchema, options)).items
      case "templates":
        requireFeature(await this.info(options), "templates")
        return (await http.get("/v1/templates", wire.templatesSchema, options)).items
      case "projection": {
        if (!this.#feed) throw new APIError(400, "project_required")
        return this.#feed.snapshot(signal)
      }
      default: {
        const [kind, id] = key
        switch (kind) {
          case "runPage":
            return this.queue.list({ cursor: id, signal })
          case "volume":
            return sameId(id, await http.get(volumePath(id), wire.volumeSchema, options))
          case "files":
            return (
              await this.#readVolume(
                () => http.get(`${volumePath(id)}/files`, wire.filesSchema, options),
                signal,
              )
            ).items
          case "job": {
            const job = sameId(id, await http.get(jobPath(id), wire.jobSchema, options))
            const prior =
              this.peek(["job", id]) ?? this.peek("jobs")?.find((summary) => summary.id === id)
            if (job.cleanup && !prior?.cleanup) this.#settled(job, true)
            return job
          }
          case "operation":
            return sameId(
              id,
              await http.get(`/v1/operations/${segment(id)}`, wire.operationSchema, options),
            )
          case "byKey":
            return http.get(
              `/v1/operations/by-key/${segment(validate(wire.keySchema, id))}`,
              wire.operationSchema,
              options,
            )
          default:
            throw new TypeError("Unknown resource")
        }
      }
    }
  }

  #settled(job: wire.Job, detail: boolean) {
    // A finishing summary must not cancel an in-flight GET owned by wait().
    const affected = detail ? "jobs" : (["job", job.id] as const)
    if (!this.inspect(affected).refreshing) this.invalidate(affected)
    this.invalidate("usage")
    this.invalidate("operations")
    this.invalidate(["operation", job.operationId])
    if (job.volumeId) this.#volumeChanged(job.volumeId, true)
  }
  #volumeChanged(id?: string, files = false) {
    this.invalidate("volumes")
    this.invalidate("usage")
    if (id) {
      this.invalidate(["volume", id])
      if (files) this.invalidate(["files", id])
    }
  }
  #volumeGuard(id: string) {
    const volume = this.peek(["volume", id]) ?? this.peek("volumes")?.find((v) => v.id === id)
    if (volume && !wire.volumeState.safeParse(volume.state).success)
      throw new APIError(409, "unknown_state")
  }
  #jobGuard(id: string) {
    const job = this.peek(["job", id]) ?? this.peek("jobs")?.find((j) => j.id === id)
    if (job && !wire.jobState.safeParse(job.state).success) throw new APIError(409, "unknown_state")
  }

  info(options?: ReadOptions) {
    return this.read("info", options)
  }
  async checkAccess(options: RequestOptions = {}) {
    await this.#http.request(
      "/v1/info",
      { ...(options.signal ? { signal: options.signal } : {}), method: "HEAD", timeoutMs: 4000 },
      async (response) => {
        if (response.status !== 200) throw new APIError(502, "invalid_response")
      },
    )
  }
  usage(options?: ReadOptions) {
    return this.read("usage", options)
  }
  volumes(options?: ReadOptions) {
    return this.read("volumes", options)
  }
  volume(id: string, options?: ReadOptions) {
    return this.read(["volume", id], options)
  }
  files(id: string, options?: ReadOptions) {
    return this.read(["files", id], options)
  }
  readonly jobs = Object.assign((options?: ReadOptions) => this.read("jobs", options), {
    start: (intent: wire.JobIntent, options?: WriteOptions) => this.run(intent, options),
    get: (id: string, options?: ReadOptions) => this.job(id, options),
    wait: (id: string, options?: WaitOptions) => this.wait(id, options),
    cancel: (id: string, options?: WriteOptions) => this.cancel(id, options),
  })
  job(id: string, options?: ReadOptions) {
    return this.read(["job", id], options)
  }
  snapshots(options?: ReadOptions) {
    return this.read("snapshots", options)
  }
  credentials(options?: ReadOptions) {
    return this.read("credentials", options)
  }
  readonly operations = Object.assign((options?: ReadOptions) => this.read("operations", options), {
    get: (id: string, options?: ReadOptions) => this.operation(id, options),
    byKey: (key: string, options?: ReadOptions) => this.byKey(key, options),
  })
  operation(id: string, options?: ReadOptions) {
    return this.read(["operation", id], options)
  }
  byKey(key: string, options?: ReadOptions) {
    return this.read(["byKey", key], options)
  }
  templates(options?: ReadOptions) {
    return this.read("templates", options)
  }
  recover(reference: Lookup, options?: RecoveryOptions) {
    return this.#receipts.recover(
      reference,
      (id, key, signal) =>
        id ? this.operation(id, { signal, force: true }) : this.byKey(key, { signal, force: true }),
      options,
    )
  }
  retry(error: Parameters<Receipts["retry"]>[0], options?: RequestOptions) {
    return this.#receipts.retry(error, options)
  }

  create(name: string, options?: WriteOptions) {
    return this.#receipts.submit(
      {
        kind: "volume",
        action: "volume.create",
        path: "/v1/volumes",
        status: 201,
        data: named(name),
        schema: wire.volumeSchema,
        invalidate: () => this.#volumeChanged(),
      },
      options,
    )
  }
  #transition(id: string, action: "wake" | "stop", options?: WriteOptions) {
    return this.#receipts.submit(
      {
        kind: "volume",
        action: `volume.${action}`,
        path: `${volumePath(id)}/${action}`,
        status: 200,
        resourceId: id,
        schema: wire.volumeSchema,
        guard: () => this.#volumeGuard(id),
        verify: (v) => v.id === id,
        invalidate: () => this.#volumeChanged(id),
      },
      options,
    )
  }
  wake(id: string, options?: WriteOptions) {
    return this.#transition(id, "wake", options)
  }
  stop(id: string, options?: WriteOptions) {
    return this.#transition(id, "stop", options)
  }
  removeVolume(id: string, options?: WriteOptions) {
    return this.#receipts.submit(
      {
        kind: "delete",
        action: "volume.delete",
        path: `${volumePath(id)}/delete`,
        resourceId: id,
        status: 200,
        data: confirm(id),
        schema: wire.deletionSchema,
        guard: () => this.#volumeGuard(id),
        verify: (v) => v.id === id,
        invalidate: () => {
          this.#cache.forget(["volume", id])
          this.#cache.forget(["files", id])
          this.#volumeChanged()
          this.invalidate("credentials")
        },
      },
      options,
    )
  }
  // The directory and its selected file share a short volume lease with each
  // other and with backup. Only these reads may wait for that lease.
  async #readVolume<T>(get: () => Promise<T>, signal?: AbortSignal) {
    const active = combine(this.#http.signal, signal)
    const waits = [80, 240]
    for (let attempt = 0; ; attempt++) {
      active.throwIfAborted()
      try {
        return await get()
      } catch (error) {
        const wait = waits[attempt]
        if (
          wait === undefined ||
          !(error instanceof APIError) ||
          error.status !== 409 ||
          error.code !== "busy" ||
          (error.retryAfterMs ?? 0) > wait
        )
          throw error
        await delay(wait, active)
      }
    }
  }
  async download(id: string, path: string, options?: RequestOptions) {
    const url = filePath(id, path)
    return (await this.#readVolume(() => this.#http.binary(url, options), options?.signal)).blob
  }
  upload(id: string, path: string, file: Blob, options?: WriteOptions) {
    checkUpload(file)
    return this.#receipts.submit(
      {
        kind: "file",
        action: "file.put",
        path: filePath(id, path),
        method: "PUT",
        data: file,
        status: 200,
        resourceId: id,
        schema: wire.fileSchema,
        verify: (v) => v.path === path && v.size === file.size,
        guard: () => this.#volumeGuard(id),
        invalidate: () => this.#volumeChanged(id, true),
      },
      options,
    )
  }
  async readFile(id: string, path: string, options?: RequestOptions) {
    requireFeature(await this.info(options), "file-revisions")
    const url = filePath(id, path, true)
    const result = await this.#readVolume(() => this.#http.binary(url, options), options?.signal)
    return { blob: result.blob, etag: decode(wire.etagSchema, result.etag) }
  }
  writeFile(id: string, path: string, file: Blob, etag: string | null, options?: WriteOptions) {
    checkUpload(file)
    return this.#receipts.submit(
      {
        kind: "file",
        action: "file.revise",
        path: filePath(id, path, true),
        method: "PUT",
        data: file,
        status: 200,
        resourceId: id,
        headers:
          etag === null ? { "If-None-Match": "*" } : { "If-Match": validate(wire.etagSchema, etag) },
        schema: wire.revisionSchema,
        verify: (v, r) => v.path === path && v.size === file.size && v.etag === r.headers.get("ETag"),
        guard: (info) => {
          requireFeature(info, "file-revisions")
          this.#volumeGuard(id)
        },
        invalidate: () => this.#volumeChanged(id, true),
      },
      options,
    )
  }

  run(intent: wire.JobIntent, options?: WriteOptions) {
    return this.#start(validate(wire.jobRequest, intent), options)
  }
  runTemplate(intent: wire.TemplateIntent, options?: WriteOptions) {
    return this.#start(validate(wire.templateRequest, intent), options)
  }
  #start(intent: wire.JobRequest | wire.TemplateIntent, options?: WriteOptions) {
    const template = "templateId" in intent
    const volumeId = intent.volumeId
    const data = JSON.stringify(intent)
    if (wire.byteLength(data) > 65536) throw new RangeError("Request exceeds 64 KiB")
    return this.#receipts.submit(
      {
        kind: "run",
        action: template ? "template.run" : "job.start",
        path: template ? "/v1/template-runs" : "/v1/jobs",
        status: 202,
        data,
        ...(volumeId ? { resourceId: volumeId } : {}),
        schema: wire.jobSchema,
        guard: (info) => {
          if (template) {
            requireFeature(info, "templates")
            if (intent.inputSHA256) requireFeature(info, "template-fetch")
          }
          if (volumeId) this.#volumeGuard(volumeId)
          for (const field of ["cpus", "memoryMB", "timeoutSeconds"] as const) {
            if ((intent[field] ?? 0) > info.limits[field]) throw new RangeError(field)
          }
        },
        verify: (job, response) =>
          job.operationId === response.headers.get("X-Operation-Id") &&
          job.volumeId === volumeId &&
          (!template ||
            (job.templateId === intent.templateId &&
              job.templateVersion === intent.version &&
              job.inputSHA256 === intent.inputSHA256)),
        invalidate: () => {
          this.invalidate("jobs")
          this.invalidate("usage")
          if (volumeId) this.#volumeChanged(volumeId)
        },
      },
      options,
    )
  }
  cancel(id: string, options?: WriteOptions) {
    return this.#receipts.submit(
      {
        kind: "cancel",
        action: "job.cancel",
        path: `${jobPath(id)}/cancel`,
        status: 200,
        resourceId: id,
        schema: wire.jobSchema,
        verify: (job) => job.id === id,
        guard: () => this.#jobGuard(id),
        invalidate: () => {
          this.invalidate("jobs")
          this.invalidate(["job", id])
        },
      },
      options,
    )
  }
  async wait(id: string, options: WaitOptions = {}) {
    const deadline = timeout(combine(this.#http.signal, options.signal), options.timeoutMs ?? 600000)
    const { signal } = deadline
    let interval = 150,
      failures = 0
    try {
      for (;;) {
        let job: wire.Job
        try {
          job = await this.job(id, { force: true, signal })
        } catch (error) {
          signal.throwIfAborted()
          if (
            !(error instanceof APIError) ||
            (![0, 408, 429].includes(error.status) && error.status < 500) ||
            ++failures >= 5
          )
            throw error
          await delay(
            Math.min(2147483647, Math.max(error.retryAfterMs ?? 0, 1000 * 2 ** (failures - 1))),
            signal,
          )
          continue
        }
        signal.throwIfAborted()
        failures = 0
        options.update?.(job)
        if (!wire.jobState.safeParse(job.state).success) throw new APIError(409, "unknown_state")
        if (job.state !== "running") return job
        await delay(interval, signal)
        interval = Math.min(2000, interval * 2)
      }
    } finally {
      deadline.clear()
    }
  }
  async terminal(id: string, cursor: number, options?: RequestOptions) {
    const path = `${jobPath(id)}/terminal?cursor=${validate(wire.count, cursor)}`
    requireFeature(await this.info(options), "terminal")
    return this.#http.get(path, wire.terminalSchema, options)
  }
  writeTerminal(id: string, input: string, options?: WriteOptions) {
    if (wire.byteLength(input) > wire.terminalInputLimit)
      throw new RangeError("Input exceeds 4096 bytes")
    return this.#receipts.submit(
      {
        kind: "terminal",
        action: "job.input",
        path: `${jobPath(id)}/terminal`,
        status: 200,
        resourceId: id,
        schema: wire.ackSchema,
        data: JSON.stringify(validate(wire.terminalRequest, { input })),
        guard: (info) => {
          requireFeature(info, "terminal")
          this.#jobGuard(id)
        },
      },
      options,
    )
  }
  preview(id: string, port: number, options?: WriteOptions) {
    const data = JSON.stringify(validate(wire.previewRequest, { port }))
    return this.#receipts.submit(
      {
        kind: "preview",
        action: "preview.create",
        path: `${jobPath(id)}/previews`,
        status: 201,
        data,
        resourceId: id,
        schema: wire.previewSchema,
        guard: (info) => {
          requireFeature(info, "preview")
          if (!info.previewPorts?.includes(port)) throw new APIError(403, "port_not_allowed")
          this.#jobGuard(id)
        },
        verify: (grant) => {
          const target = new URL(grant.url)
          const management = new URL(this.#http.root)
          return (
            target.protocol === "http:" &&
            /^127(?:\.\d+){3}$/.test(target.hostname) &&
            target.hostname !== management.hostname &&
            grant.url === `${target.origin}/${segment(grant.previewId)}` &&
            grant.port === port &&
            Date.parse(grant.expiresAt) > Date.now()
          )
        },
      },
      options,
    )
  }
  async revokePreview(id: string, previewId: string, options?: WriteOptions): Promise<void> {
    const data = JSON.stringify(validate(wire.revokePreviewRequest, { previewId }))
    await this.#receipts.submit(
      {
        kind: "revokePreview",
        action: "preview.revoke",
        path: `${jobPath(id)}/previews/revoke`,
        status: 200,
        data,
        resourceId: id,
        schema: wire.previewRevokedSchema,
        verify: (v) => !v.previewId || v.previewId === previewId,
      },
      options,
    )
  }
  openPty(id: string, options: PtyOptions) {
    return openPty(this.#http, this.#receipts, id, options, (info) => {
      requireFeature(info, "pty")
      if (!info.runnerReady) throw new APIError(503, "runner_unavailable")
      this.#jobGuard(id)
    })
  }

  backup(id: string, options?: WriteOptions) {
    return this.#receipts.submit(
      {
        kind: "backup",
        action: "snapshot.create",
        path: `${volumePath(id)}/snapshots`,
        status: 201,
        resourceId: id,
        schema: wire.snapshotSchema,
        verify: (s) => s.volumeId === id,
        guard: () => this.#volumeGuard(id),
        invalidate: () => {
          this.invalidate("snapshots")
          this.#volumeChanged(id)
        },
      },
      options,
    )
  }
  restore(id: string, name: string, options?: WriteOptions) {
    return this.#receipts.submit(
      {
        kind: "volume",
        action: "snapshot.restore",
        path: `/v1/snapshots/${segment(id)}/restore`,
        status: 201,
        data: named(name),
        schema: wire.volumeSchema,
        resourceId: id,
        invalidate: () => this.#volumeChanged(),
      },
      options,
    )
  }
  removeSnapshot(id: string, options?: WriteOptions) {
    const volumeId = this.peek("snapshots")?.find((s) => s.id === id)?.volumeId
    return this.#receipts.submit(
      {
        kind: "delete",
        action: "snapshot.delete",
        path: `/v1/snapshots/${segment(id)}/delete`,
        status: 200,
        resourceId: id,
        data: confirm(id),
        schema: wire.deletionSchema,
        verify: (s) => s.id === id,
        invalidate: () => {
          this.invalidate("snapshots")
          this.#volumeChanged(volumeId)
        },
      },
      options,
    )
  }
  async exportVolume(id: string, options?: RequestOptions) {
    return (await this.#http.binary(`${volumePath(id)}/export`, options)).blob
  }
  importVolume(name: string, file: Blob, options?: WriteOptions) {
    if (!(file instanceof Blob)) throw new TypeError("Expected a Blob")
    return this.#receipts.submit(
      {
        kind: "volume",
        action: "volume.import",
        path: `/v1/volumes/import?name=${encodeURIComponent(validate(wire.nameSchema, name))}`,
        status: 201,
        schema: wire.volumeSchema,
        data: file,
        invalidate: () => this.#volumeChanged(),
      },
      options,
    )
  }
  issue(name: string, ttlSeconds: number, volumeId?: string, options?: WriteOptions) {
    const data = validate(wire.issueRequest, { name, ttlSeconds, ...(volumeId ? { volumeId } : {}) })
    return this.#receipts.submit(
      {
        kind: "issue",
        action: "credential.issue",
        path: "/v1/credentials",
        status: 201,
        data: JSON.stringify(data),
        schema: wire.issuedSchema,
        verify: (c) => (c.volumeId ?? "") === (volumeId ?? ""),
        invalidate: () => this.invalidate("credentials"),
      },
      options,
    )
  }
  approve(code: string, name: string, ttlSeconds: number, volumeId?: string, options?: WriteOptions) {
    const data = validate(wire.approvalRequest, {
      name,
      code,
      ttlSeconds,
      ...(volumeId ? { volumeId } : {}),
    })
    return this.#receipts.submit(
      {
        kind: "approve",
        action: "credential.pair",
        path: "/v1/pairing/approve",
        status: 201,
        data: JSON.stringify(data),
        schema: wire.credentialSchema,
        verify: (c) => (c.volumeId ?? "") === (volumeId ?? ""),
        invalidate: () => this.invalidate("credentials"),
      },
      options,
    )
  }
  revoke(id: string, options?: WriteOptions) {
    return this.#receipts.submit(
      {
        kind: "revoke",
        action: "credential.revoke",
        path: `/v1/credentials/${segment(id)}/revoke`,
        status: 200,
        resourceId: id,
        schema: wire.credentialSchema,
        verify: (c) => c.id === id && c.revoked,
        invalidate: () => this.invalidate("credentials"),
      },
      options,
    )
  }
}
