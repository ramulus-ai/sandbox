// SPDX-License-Identifier: Apache-2.0

import {
  type Change,
  changeSchema,
  compareRevision,
  eventPageSchema,
  type ProjectProjection,
  projectionSchema,
  type RunView,
  runSchema,
} from "@sandbox/contracts"
import type { Projections } from "./cache.js"
import { lines, parseFrame } from "./stream.js"
import {
  APIError,
  body,
  combine,
  decode,
  delay,
  type RequestOptions,
  segment,
  type Transport,
} from "./transport.js"

export type ProjectStatus = "syncing" | "live" | "polling" | "offline" | "revoked"
export interface WatchOptions extends RequestOptions {
  onStatus?: (status: ProjectStatus) => void
  visibleRunIds?: () => readonly string[]
}

function resync() {
  return new APIError(410, "resync")
}

async function* changes(response: Response, signal: AbortSignal) {
  let data: string[] = [],
    id = "",
    event = "",
    size = 0
  for await (const line of lines(response, "text/event-stream", signal, 65536)) {
    if (!line) {
      if (event === "revoked" || event === "authz_changed") throw new APIError(403, "scope_changed")
      if (event === "reset" && data.length) {
        const payload = parseFrame(data.join("\n"))
        if (
          payload &&
          typeof payload === "object" &&
          "code" in payload &&
          payload.code === "unauthorized"
        )
          throw new APIError(403, "scope_changed")
      }
      if (event === "reset" || event === "resync" || event === "overflow") throw resync()
      if (data.length && (event === "change" || event === "message" || event === "")) {
        const change = decode(changeSchema, parseFrame(data.join("\n")))
        if (id && id !== change.id) throw resync()
        yield change
      }
      id = ""
      event = ""
      data = []
      size = 0
      continue
    }
    if (line.startsWith(":")) continue
    size += line.length
    if (size > 65536) throw resync()
    const split = line.indexOf(":")
    const field = split < 0 ? line : line.slice(0, split)
    const value = split < 0 ? "" : line.slice(split + 1).replace(/^ /, "")
    if (field === "id") id = value
    if (field === "event") event = value
    if (field === "data") data.push(value)
  }
}

const activeStates = new Set(["queued", "assigned", "running", "canceling", "recovery"])

// Run details have a project-scoped lookup. Node and usage changes require
// the authorized snapshot, since visibility may differ per principal.
export class ProjectFeed {
  readonly #http: Transport
  readonly #cache: Projections
  readonly #path: string
  readonly #revoke: (error: APIError) => void
  #version: string | undefined
  #current: AbortSignal | undefined
  #offset = 0
  #pollSupported = true

  constructor(http: Transport, cache: Projections, revoke: (error: APIError) => void) {
    this.#http = http
    this.#cache = cache
    this.#revoke = revoke
    this.#path = `/v2/projects/${segment(http.projectId ?? "")}`
    this.#version = http.authzVersion
  }
  get active() {
    return this.#current !== undefined && !this.#current.aborted
  }

  #denied(): never {
    const error = new APIError(403, "scope_changed")
    this.#revoke(error)
    throw error
  }
  async snapshot(signal: AbortSignal) {
    const view = await this.#http.get(`${this.#path}/projection`, projectionSchema, { signal })
    signal.throwIfAborted()
    if (
      view.projectId !== this.#http.projectId ||
      (this.#version !== undefined && this.#version !== view.authzVersion)
    )
      this.#denied()
    this.#version = view.authzVersion
    this.#cache.reconcilePages()
    return view
  }
  async #run(id: string, signal: AbortSignal) {
    const run = await this.#http.get(`${this.#path}/runs/${segment(id)}`, runSchema, { signal })
    signal.throwIfAborted()
    if (run.projectId !== this.#http.projectId || run.runId !== id) this.#denied()
    return run
  }

  async #apply(
    view: ProjectProjection,
    change: Change,
    signal: AbortSignal,
  ): Promise<ProjectProjection> {
    if (change.previous !== view.cursor || change.kind === "invalidate") throw resync()
    const next = { ...view, cursor: change.id }
    const removed = change.kind === "removed"
    const id = change.resourceId
    switch (change.entity) {
      case "run": {
        const prior = view.runs.find((r) => r.runId === id)
        if (prior && compareRevision(change.revision, prior.revision) <= 0) return next
        if (removed) {
          if (view.nextRunCursor) throw resync()
          next.runs = view.runs.filter((r) => r.runId !== id)
          this.#cache.reconcilePages()
        } else {
          const run = await this.#run(id, signal)
          if (compareRevision(run.revision, change.revision) < 0) throw resync()
          this.#cache.reconcilePages(run)
          if (prior) next.runs = view.runs.map((r) => (r.runId === id ? run : r))
          // Admission publishes revision one. A later revision for an older
          // page must not push an unrelated run off the newest page.
          else if (change.revision === "1" || view.runs.length < 100) {
            next.runs = [run, ...view.runs.slice(0, 99)]
            if (view.runs.length >= 100) next.nextRunCursor = next.runs[99]?.runId
          }
          if (run.jobId) this.#cache.invalidate(["job", run.jobId])
          if (run.volumeId && run.cleanup) {
            this.#cache.invalidate(["files", run.volumeId])
            this.#cache.invalidate(["volume", run.volumeId])
          }
        }
        this.#cache.invalidate("jobs")
        break
      }
      case "node": {
        const node = view.nodes.find((n) => n.nodeId === id)
        if (node && compareRevision(change.revision, node.revision) <= 0) break
        if (!removed) throw resync()
        next.nodes = view.nodes.filter((n) => n.nodeId !== id)
        break
      }
      case "volume":
        this.#cache.invalidate("volumes")
        if (removed) {
          this.#cache.forget(["volume", id])
          this.#cache.forget(["files", id])
        } else {
          this.#cache.invalidate(["volume", id])
          this.#cache.invalidate(["files", id])
        }
        break
      case "snapshot":
        this.#cache.invalidate("snapshots")
        break
      case "operation":
        this.#cache.invalidate("operations")
        this.#cache.invalidate(["operation", id])
        break
      case "usage":
        throw resync()
    }
    return next
  }

  async #poll(view: ProjectProjection, options: WatchOptions, signal: AbortSignal) {
    if (this.#pollSupported) {
      try {
        const page = await this.#http.request(
          `${this.#path}/events?poll=1`,
          {
            headers: { Accept: "application/json", "Last-Event-ID": view.cursor },
            signal,
          },
          (response) => body(response, eventPageSchema),
        )
        // A bounded event page is already filtered by the server. No active
        // task polling runs alongside a working metadata feed.
        let next = view
        const seen = new Set([view.cursor])
        for (const item of page.items) {
          if (item.projectId !== view.projectId || item.authzVersion !== view.authzVersion)
            this.#denied()
          if (seen.has(item.id)) continue
          seen.add(item.id)
          next = await this.#apply(next, item, signal)
        }
        if (next.cursor !== page.cursor) throw resync()
        return next
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof APIError) || ![404, 405, 501, 502, 503, 504].includes(error.status))
          throw error
        if ([404, 405, 501].includes(error.status)) this.#pollSupported = false
      }
    }
    const visible = options.visibleRunIds?.()
    const active = view.runs.filter(
      (r) => activeStates.has(r.state) && (!visible || visible.includes(r.runId)),
    )
    if (!active.length || !this.#cache.visible) return view
    const updates = new Map<string, RunView>()
    // Cap each fallback pass and rotate across longer lists.
    for (let i = 0; i < Math.min(8, active.length); i++) {
      const prior = active[this.#offset++ % active.length]
      if (!prior || !this.#cache.visible) break
      const latest = await this.#run(prior.runId, signal)
      if (compareRevision(latest.revision, prior.revision) > 0) updates.set(prior.runId, latest)
    }
    return updates.size ? { ...view, runs: view.runs.map((r) => updates.get(r.runId) ?? r) } : view
  }

  async watch(options: WatchOptions) {
    if (this.active) throw new APIError(409, "already_subscribed")
    const signal = combine(this.#http.signal, options.signal)
    signal.throwIfAborted()
    this.#current = signal
    let view: ProjectProjection | undefined,
      failures = 0,
      resets = 0
    let status: ProjectStatus | undefined
    const report = (next: ProjectStatus) => {
      if (next === status || this.#current !== signal) return
      status = next
      options.onStatus?.(next)
    }
    const seen = new Set<string>()
    const publish = (next: ProjectProjection) => {
      signal.throwIfAborted()
      view = next
      this.#cache.publish("projection", next)
    }
    try {
      for (;;) {
        signal.throwIfAborted()
        try {
          if (!view) {
            report("syncing")
            view = await this.#cache.read("projection", { signal, force: true })
            seen.clear()
            seen.add(view.cursor)
          }
          const response = await this.#http.request(
            `${this.#path}/events`,
            {
              headers: { Accept: "text/event-stream", "Last-Event-ID": view.cursor },
              signal,
            },
            async (response) => response,
          )
          report("live")
          for await (const change of changes(response, signal)) {
            if (change.projectId !== view.projectId || change.authzVersion !== view.authzVersion)
              this.#denied()
            if (seen.has(change.id)) continue
            if (this.#cache.peek("projection") !== view) throw resync()
            publish(await this.#apply(view, change, signal))
            view = this.#cache.peek("projection")
            if (!view) throw resync()
            seen.add(change.id)
            if (seen.size > 512) {
              const first = seen.values().next().value
              if (first !== undefined) seen.delete(first)
            }
            resets = 0
            failures = 0
          }
          throw new APIError(0, "stream_ended")
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof APIError) {
            if (error.status === 401 || error.status === 403) this.#denied()
            if (
              error.status === 410 ||
              ["invalid_frame", "frame_overflow", "incomplete_frame", "invalid_response"].includes(
                error.code,
              )
            ) {
              view = undefined
              if (++resets <= 2) continue
            } else if (error.status === 404 && !view) throw error
          }
          report(view ? "polling" : "offline")
          const retry = error instanceof APIError ? (error.retryAfterMs ?? 0) : 0
          await delay(
            Math.min(2147483647, Math.max(retry, Math.min(15000, 1000 * 2 ** Math.min(4, failures++)))),
            signal,
          )
          if (view && this.#cache.visible) {
            try {
              const polled = await this.#poll(view, options, signal)
              if (polled !== view) {
                publish(polled)
                view = this.#cache.peek("projection")
              }
            } catch (error) {
              signal.throwIfAborted()
              if (error instanceof APIError && error.status === 410) {
                view = undefined
                continue
              }
              report("offline")
              if (error instanceof APIError && ![0, 408, 429, 503].includes(error.status))
                view = undefined
            }
          }
        }
      }
    } catch (error) {
      if (this.#http.signal.aborted && this.#http.signal.reason instanceof APIError) report("revoked")
      if (!signal.aborted || this.#http.signal.reason instanceof APIError) throw error
    } finally {
      if (this.#current === signal) this.#current = undefined
    }
  }
}
