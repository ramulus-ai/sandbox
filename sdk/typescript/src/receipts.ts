// SPDX-License-Identifier: Apache-2.0

import { type Info, keySchema, type Operation } from "@sandbox/contracts"
import {
  APIError,
  body,
  combine,
  delay,
  type Parser,
  type RequestOptions,
  type Transport,
  timeout,
  validate,
} from "./transport.js"

export interface Receipt {
  readonly origin: string
  readonly credentialId: string
  readonly projectId?: string
  readonly authzVersion?: string
  readonly volumeId?: string
  readonly kind: string
  readonly action?: string
  readonly key: string
  readonly id?: string
  readonly resourceId?: string
}
export type TrackPhase = "pending" | "accepted" | "rejected" | "unknown"
export type Tracker = (phase: TrackPhase, entry: Receipt) => void
export interface WriteOptions extends RequestOptions {
  key?: string
  track?: Tracker
}
export interface RecoveryOptions extends RequestOptions {
  timeoutMs?: number
}
export type Lookup = { key: string; operationId?: string | undefined } | Receipt

export function newKey(): string {
  return crypto.randomUUID()
}

export class Unconfirmed extends Error {
  readonly key: string
  readonly operationId: string | undefined
  readonly code: string
  constructor(key: string, operationId?: string, code = "unknown_outcome") {
    super("Check the original operation before continuing")
    this.name = "Unconfirmed"
    this.key = key
    this.operationId = operationId
    this.code = code
    Object.defineProperty(this, "key", { enumerable: false })
  }
}

export type Admission<T> =
  | { kind: "accepted"; operationId: string; value: T }
  | { kind: "rejected"; status: number; code: string; operationId?: string }
  | { kind: "unknown"; key: string; operationId?: string }

// The callback must forward options to one mutation. Local validation and
// preflight errors still throw because no admission attempt was made.
export async function admit<T>(
  submit: (options: WriteOptions) => Promise<T>,
  options: WriteOptions = {},
): Promise<Admission<T>> {
  let id: string | undefined
  let attempted = false
  try {
    const value = await submit({
      ...options,
      track(phase, entry) {
        attempted = true
        id = entry.id
        options.track?.(phase, entry)
      },
    })
    if (!id) throw new TypeError("Pass the supplied options to one mutation")
    return { kind: "accepted", operationId: id, value }
  } catch (error) {
    const operation = id ? { operationId: id } : {}
    if (error instanceof Unconfirmed) return { kind: "unknown", key: error.key, ...operation }
    if (attempted && error instanceof APIError)
      return { kind: "rejected", status: error.status, code: error.code, ...operation }
    throw error
  }
}

export interface ChangeRequest<T> {
  path: string
  kind: string
  action: string
  status: number
  data?: string | Blob
  headers?: Record<string, string>
  method?: "POST" | "PUT"
  resourceId?: string
  schema: Parser<T>
  verify?: (result: T, response: Response) => boolean
  guard?: (info: Info) => void
  invalidate?: () => void
}

function definitive(error: unknown): error is APIError {
  if (!(error instanceof APIError)) return false
  if (["pending", "unknown_outcome", "http_error"].includes(error.code)) return false
  if (
    error.status === 503 &&
    ["runner_unavailable", "backup_lag", "backup_offline"].includes(error.code)
  )
    return true
  return error.status >= 400 && error.status < 500 && error.status !== 408
}

function scope(http: Transport, info: Info) {
  const authzVersion = info.authzVersion ?? http.authzVersion
  return {
    origin: http.root,
    credentialId: info.credentialId,
    ...(http.projectId ? { projectId: http.projectId } : {}),
    ...(authzVersion ? { authzVersion } : {}),
    ...(info.volumeId ? { volumeId: info.volumeId } : {}),
  }
}
function matches(record: Receipt, http: Transport, info: Info) {
  const other = scope(http, info)
  return (
    record.origin === other.origin &&
    record.credentialId === other.credentialId &&
    record.projectId === other.projectId &&
    record.authzVersion === other.authzVersion &&
    record.volumeId === other.volumeId
  )
}

export class Receipts {
  readonly #http: Transport
  readonly #track: Tracker | undefined
  readonly #info: (options: RequestOptions) => Promise<Info>
  readonly #invalidate: (record: Receipt) => void
  #replays = new WeakMap<Unconfirmed, (options: RequestOptions) => Promise<unknown>>()

  constructor(
    http: Transport,
    info: (options: RequestOptions) => Promise<Info>,
    invalidate: (entry: Receipt) => void,
    track?: Tracker,
  ) {
    this.#http = http
    this.#info = info
    this.#invalidate = invalidate
    this.#track = track
  }
  clear() {
    this.#replays = new WeakMap()
  }
  async submit<T>(
    request: ChangeRequest<T>,
    options: WriteOptions = {},
    original?: Receipt,
  ): Promise<T> {
    const key = validate(keySchema, options.key ?? newKey())
    const signal = combine(this.#http.signal, options.signal)
    const info = await this.#info({ signal })
    signal.throwIfAborted()
    if (original && !matches(original, this.#http, info)) throw new APIError(403, "scope_changed")
    request.guard?.(info)
    let entry: Receipt = Object.freeze({
      ...scope(this.#http, info),
      kind: request.kind,
      action: request.action,
      key,
      ...(request.resourceId ? { resourceId: request.resourceId } : {}),
    })
    const track = (phase: TrackPhase) => {
      if (this.#http.signal.aborted) return
      for (const report of [this.#track, options.track]) {
        // UI/storage failures after dispatch cannot change an admission result.
        try {
          report?.(phase, entry)
        } catch {
          /* The SDK still holds the original key. */
        }
      }
    }
    track("pending")
    signal.throwIfAborted()
    try {
      const result = await this.#http.request(
        request.path,
        {
          method: request.method ?? "POST",
          data: request.data ?? "{}",
          signal,
          timeoutMs: 120000,
          headers: { ...request.headers, "Idempotency-Key": key },
          onReceipt: (id) => {
            entry = Object.freeze({ ...entry, id })
          },
        },
        async (response) => {
          const value = await body(response, request.schema)
          if (
            !entry.id ||
            response.status !== request.status ||
            (request.verify && !request.verify(value, response))
          ) {
            throw new APIError(502, "invalid_response")
          }
          return value
        },
      )
      track("accepted")
      return result
    } catch (error) {
      if (definitive(error)) {
        track("rejected")
        throw error
      }
      const uncertain = new Unconfirmed(
        key,
        entry.id,
        error instanceof APIError ? error.code : undefined,
      )
      if (
        !this.#http.signal.aborted &&
        !["issue", "approve", "terminal", "pty", "preview"].includes(entry.kind)
      ) {
        this.#replays.set(uncertain, (opts) => this.submit(request, { ...opts, key }, entry))
      }
      track("unknown")
      throw uncertain
    } finally {
      if (!this.#http.signal.aborted) {
        this.#invalidate(entry)
        request.invalidate?.()
      }
    }
  }

  async retry(error: Unconfirmed, options: RequestOptions = {}): Promise<unknown> {
    const replay = this.#replays.get(error)
    if (!replay) throw new APIError(409, "replay_unavailable")
    this.#replays.delete(error)
    return replay(options)
  }

  async recover(
    reference: Lookup,
    lookup: (id: string | undefined, key: string, signal: AbortSignal) => Promise<Operation>,
    options: RecoveryOptions = {},
  ): Promise<Operation | undefined> {
    const key = validate(keySchema, reference.key)
    const parent = combine(this.#http.signal, options.signal)
    const deadline = timeout(parent, Math.min(options.timeoutMs ?? 120000, 120000))
    const { signal } = deadline
    try {
      if ("origin" in reference && !matches(reference, this.#http, await this.#info({ signal }))) {
        throw new APIError(403, "scope_changed")
      }
      const id = "origin" in reference ? reference.id : reference.operationId
      for (let attempt = 0; ; attempt++) {
        let wait = Math.min(15000, 1000 * 2 ** Math.min(4, attempt)) * (0.9 + Math.random() * 0.1)
        try {
          return await lookup(id, key, signal)
        } catch (error) {
          if (
            !(error instanceof APIError) ||
            !(
              [0, 404, 408, 429].includes(error.status) ||
              error.status >= 500 ||
              ["pending", "unknown_outcome"].includes(error.code)
            )
          )
            throw error
          wait = Math.max(wait, error.retryAfterMs ?? 0)
        }
        await delay(Math.min(wait, 120000), signal)
      }
    } catch (error) {
      parent.throwIfAborted()
      if (signal.aborted) return undefined
      throw error
    } finally {
      deadline.clear()
    }
  }
}
