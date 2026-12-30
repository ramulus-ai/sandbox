// SPDX-License-Identifier: Apache-2.0

import type {
  Credential,
  FileEntry,
  Info,
  Job,
  Operation,
  ProjectProjection,
  RunPage,
  RunView,
  Snapshot,
  Template,
  Usage,
  Volume,
} from "@sandbox/contracts"
import { APIError, cancellable, type ReadOptions } from "./transport.js"

interface Collections {
  info: Info
  usage: Usage
  volumes: Volume[]
  jobs: Job[]
  snapshots: Snapshot[]
  operations: Operation[]
  credentials: Credential[]
  templates: Template[]
  projection: ProjectProjection
}
interface Details {
  volume: Volume
  files: FileEntry[]
  job: Job
  operation: Operation
  byKey: Operation
  runPage: RunPage
}
export type ResourceKey = keyof Collections | readonly [keyof Details, string]
export type Resource<K extends ResourceKey> = K extends keyof Collections
  ? Collections[K]
  : K extends readonly [infer T extends keyof Details, string]
    ? Details[T]
    : never

export interface ResourceState<T> {
  readonly data: T | undefined
  readonly updatedAt: number | undefined
  readonly refreshing: boolean
  readonly stale: boolean
  readonly error: unknown
}
const empty: ResourceState<never> = {
  data: undefined,
  updatedAt: undefined,
  refreshing: false,
  stale: true,
  error: undefined,
}
const freshMs = 15000
const idleMs = 300000
const capacity = 100
interface Flight {
  controller: AbortController
  promise: Promise<unknown>
  readers: number
}
interface Entry {
  key: ResourceKey
  state: ResourceState<unknown>
  listeners: Set<() => void>
  touched: number
  flight?: Flight
  timer?: ReturnType<typeof setTimeout>
}

function same(a: unknown, b: unknown) {
  // Parsed JSON has deterministic field order. Preserve references when
  // polling repeats identical data, including empty pages.
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}
function notify(entry: Entry) {
  for (const listener of [...entry.listeners]) {
    if (!entry.listeners.has(listener)) continue
    // A faulty observer must not interrupt the delivery of other snapshots
    // or turn a confirmed write into a failed one during invalidation.
    try {
      listener()
    } catch (error) {
      globalThis.reportError?.(error)
    }
  }
}
function stop(entry: Entry, reason?: unknown) {
  clearTimeout(entry.timer)
  delete entry.timer
  const flight = entry.flight
  delete entry.flight
  flight?.controller.abort(reason)
}

// One cache per immutable Transport. Raw file bytes, terminal data, commands,
// tokens and PTY capabilities never have a ResourceKey.
export class Projections {
  readonly #entries = new Map<string, Entry>()
  readonly #load: (key: ResourceKey, signal: AbortSignal) => Promise<unknown>
  #visible = true
  #closed = false
  constructor(load: (key: ResourceKey, signal: AbortSignal) => Promise<unknown>) {
    this.#load = load
  }
  get visible() {
    return this.#visible
  }

  #entry(key: ResourceKey) {
    if (this.#closed) throw new DOMException("Client closed", "AbortError")
    const id = JSON.stringify(key)
    let entry = this.#entries.get(id)
    if (!entry) {
      entry = {
        key: typeof key === "string" ? key : [...key],
        listeners: new Set(),
        state: empty,
        touched: Date.now(),
      }
      this.#entries.set(id, entry)
    }
    entry.touched = Date.now()
    return entry
  }
  #schedule(entry: Entry, after?: number) {
    clearTimeout(entry.timer)
    delete entry.timer
    if (this.#closed || entry.flight) return
    if (!entry.listeners.size) {
      entry.touched = Date.now()
      const idle = [...this.#entries.values()].filter((e) => !e.listeners.size && !e.flight)
      if (idle.length > capacity) {
        idle.sort((a, b) => a.touched - b.touched)
        for (const e of idle.slice(0, idle.length - capacity)) this.forget(e.key)
      }
      if (!this.#entries.has(JSON.stringify(entry.key))) return
      entry.timer = setTimeout(() => this.forget(entry.key), idleMs)
      // Idle cache entries should not keep a Node automation alive.
      const timer: unknown = entry.timer
      if (typeof timer === "object" && timer && "unref" in timer && typeof timer.unref === "function")
        timer.unref()
    } else if (
      this.#visible &&
      entry.key !== "projection" &&
      (entry.key[0] !== "runPage" || after !== undefined || entry.state.stale) &&
      (entry.state.data !== undefined || after !== undefined)
    ) {
      const next =
        after ??
        (entry.state.stale ? 0 : Math.max(0, (entry.state.updatedAt ?? 0) + freshMs - Date.now()))
      entry.timer = setTimeout(
        () => {
          if (this.#visible && entry.listeners.size) this.#start(entry)
        },
        Math.min(next, 2147483647),
      )
    }
  }
  setVisible(visible: boolean) {
    if (this.#visible === visible) return
    this.#visible = visible
    for (const entry of this.#entries.values()) if (entry.listeners.size) this.#schedule(entry)
  }
  inspect<K extends ResourceKey>(key: K) {
    const entry = this.#entries.get(JSON.stringify(key))
    return (entry?.state ?? empty) as ResourceState<Resource<K>>
  }
  peek<K extends ResourceKey>(key: K) {
    return this.inspect(key).data
  }

  subscribe(key: ResourceKey, listener: () => void, signal?: AbortSignal): () => void {
    if (signal?.aborted || this.#closed) return () => {}
    const entry = this.#entry(key)
    const wrapped = () => listener()
    entry.listeners.add(wrapped)
    this.#schedule(entry)
    const release = () => {
      signal?.removeEventListener("abort", release)
      if (!entry.listeners.delete(wrapped) || entry.listeners.size) return
      if (entry.flight?.readers === 0) stop(entry)
      if (!entry.flight && entry.state.refreshing) entry.state = { ...entry.state, refreshing: false }
      this.#schedule(entry)
    }
    signal?.addEventListener("abort", release, { once: true })
    return release
  }
  async read<K extends ResourceKey>(key: K, options: ReadOptions = {}): Promise<Resource<K>> {
    const { signal, force } = options
    signal?.throwIfAborted()
    const entry = this.#entry(key)
    const { data, stale, updatedAt } = entry.state
    if (
      !force &&
      !stale &&
      data !== undefined &&
      updatedAt !== undefined &&
      Date.now() - updatedAt < freshMs
    ) {
      this.#schedule(entry)
      return data as Resource<K>
    }
    const flight = entry.flight ?? this.#start(entry)
    flight.readers++
    try {
      return (await (signal ? cancellable(flight.promise, signal) : flight.promise)) as Resource<K>
    } finally {
      flight.readers--
      if (entry.flight === flight && !flight.readers && !entry.listeners.size) {
        stop(entry)
        entry.state = { ...entry.state, refreshing: false }
        this.#schedule(entry)
      }
    }
  }
  #start(entry: Entry) {
    clearTimeout(entry.timer)
    const controller = new AbortController()
    const pending = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return this.#load(entry.key, controller.signal)
    })
    const flight: Flight = { controller, promise: cancellable(pending, controller.signal), readers: 0 }
    entry.flight = flight
    entry.state = { ...entry.state, refreshing: true, stale: true, error: undefined }
    flight.promise = flight.promise.then(
      (data) => {
        controller.signal.throwIfAborted()
        delete entry.flight
        return this.#commit(entry, data)
      },
      (error) => {
        if (entry.flight === flight) {
          delete entry.flight
          const missing = error instanceof APIError && [403, 404].includes(error.status)
          entry.state = { ...(missing ? empty : entry.state), stale: true, refreshing: false, error }
          this.#schedule(
            entry,
            missing
              ? undefined
              : Math.max(freshMs, error instanceof APIError ? (error.retryAfterMs ?? 0) : 0),
          )
          notify(entry)
        }
        throw error
      },
    )
    // A scheduled refresh has no awaiting reader. Its error is in inspect().
    void flight.promise.catch(() => {})
    notify(entry)
    return flight
  }
  #commit(entry: Entry, value: unknown) {
    const data = same(entry.state.data, value) ? entry.state.data : value
    entry.state = { data, updatedAt: Date.now(), stale: false, refreshing: false, error: undefined }
    this.#schedule(entry)
    notify(entry)
    return data
  }
  publish<K extends ResourceKey>(key: K, value: Resource<K>) {
    const entry = this.#entry(key)
    stop(entry)
    this.#commit(entry, value)
  }
  // Run history follows the project feed. Never start a separate interval
  // per page. A fresh snapshot after a gap also invalidates visible history.
  reconcilePages(run?: RunView) {
    for (const entry of [...this.#entries.values()]) {
      if (typeof entry.key === "string" || entry.key[0] !== "runPage") continue
      const page = entry.state.data as RunPage | undefined
      if (!run) {
        this.invalidate(entry.key)
        continue
      }
      const current = page?.items.find((r) => r.runId === run.runId)
      if (!page || !current || BigInt(current.revision) >= BigInt(run.revision)) continue
      if (entry.flight || entry.state.stale || !entry.listeners.size) {
        this.invalidate(entry.key)
        continue
      }
      this.#commit(entry, { ...page, items: page.items.map((r) => (r.runId === run.runId ? run : r)) })
    }
  }
  invalidate(key: ResourceKey) {
    const entry = this.#entries.get(JSON.stringify(key))
    if (!entry) return
    stop(entry)
    entry.state = { ...entry.state, stale: true, refreshing: false }
    this.#schedule(entry, 0)
    notify(entry)
  }
  forget(key: ResourceKey, reason?: unknown) {
    const id = JSON.stringify(key)
    const entry = this.#entries.get(id)
    if (!entry) return
    stop(entry, reason)
    entry.state = empty
    if (!entry.listeners.size) this.#entries.delete(id)
    notify(entry)
  }
  clear(reason?: unknown, close = false) {
    this.#closed = close
    const entries = [...this.#entries.values()]
    for (const entry of entries) {
      stop(entry, reason)
      entry.state = !close && reason instanceof APIError ? { ...empty, error: reason } : empty
      if (!entry.listeners.size || close) this.#entries.delete(JSON.stringify(entry.key))
    }
    for (const entry of entries) {
      notify(entry)
      if (close) entry.listeners.clear()
    }
  }
}
