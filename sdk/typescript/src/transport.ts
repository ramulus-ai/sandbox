// SPDX-License-Identifier: Apache-2.0

import { bearerSchema, errorSchema, resourceId } from "@sandbox/contracts"

export interface Endpoint {
  baseUrl?: string
  fetch?: typeof globalThis.fetch
}
export interface Connection extends Endpoint {
  projectId?: string
  authzVersion?: string
  session?: boolean
  csrfToken?: string
}
export interface RequestOptions {
  signal?: AbortSignal
}
export interface ReadOptions extends RequestOptions {
  force?: boolean
}

export type Parser<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } }

export class APIError extends Error {
  readonly status: number
  readonly code: string
  readonly operationId: string | undefined
  readonly retryAfterMs: number | undefined
  constructor(status: number, code: string, operationId?: string, retryAfterMs?: number) {
    super(`Sandbox request failed (${status}, ${code})`)
    this.name = "APIError"
    this.status = status
    this.code = code
    this.operationId = operationId
    this.retryAfterMs = retryAfterMs
  }
}
export function validate<T>(schema: Parser<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new TypeError("Invalid Sandbox request")
  return result.data
}
export function decode<T>(schema: Parser<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new APIError(502, "invalid_response")
  return result.data
}
export function segment(id: string) {
  return encodeURIComponent(validate(resourceId, id))
}
export function combine(signal: AbortSignal, other?: AbortSignal) {
  return other ? AbortSignal.any([signal, other]) : signal
}

// Some embedders supply a fetch implementation that does not respect abort.
export function cancellable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort)
        if (signal.aborted) abort()
        else resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", abort)
        reject(signal.aborted ? signal.reason : error)
      },
    )
    if (signal.aborted) abort()
  })
}
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort)
      resolve()
    }, ms)
    signal.addEventListener("abort", abort, { once: true })
  })
}
export function timeout(signal: AbortSignal, ms: number) {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 2147483647) throw new RangeError("Invalid timeout")
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new APIError(408, "timeout")), ms)
  return { signal: combine(signal, deadline.signal), clear: () => clearTimeout(timer) }
}

function serverRoot(baseUrl?: string) {
  const origin = globalThis.location?.origin
  const root = baseUrl ?? origin ?? "http://127.0.0.1:7460"
  let url: URL
  try {
    url = new URL(root)
  } catch {
    throw new TypeError("Invalid Sandbox origin")
  }
  const host = url.hostname
  const local = host === "localhost" || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host)
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
    url.username ||
    url.password ||
    /[?#\\]/.test(root) ||
    (origin && origin !== url.origin)
  ) {
    throw new TypeError("Expected same-origin HTTPS or loopback server")
  }
  return url.href.replace(/\/+$/, "")
}
function retryAfter(header: string | null) {
  if (!header) return
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  if (Number.isFinite(ms)) return Math.max(0, ms)
}
export function contentType(response: Response) {
  return response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
}
async function json(response: Response, limit = 64 * 1024 * 1024): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel()
    throw new APIError(502, "invalid_response")
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let length = 0,
    text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      length += value.byteLength
      if (length > limit) throw new RangeError()
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    await reader.cancel().catch(() => {})
    throw new APIError(502, "invalid_response")
  } finally {
    reader.releaseLock()
  }
}
export async function body<T>(response: Response, schema: Parser<T>): Promise<T> {
  if (contentType(response) !== "application/json") {
    await response.body?.cancel()
    throw new APIError(502, "invalid_response")
  }
  return decode(schema, await json(response))
}

export interface Exchange extends RequestOptions {
  method?: "POST" | "PUT" | "HEAD"
  data?: Blob | string
  headers?: Record<string, string>
  anonymous?: boolean
  onReceipt?: (id: string) => void
  timeoutMs?: number
}

// An instance owns exactly one endpoint, credential and project. All paths
// are assembled by the SDK from fixed routes and validated path segments.
export class Transport {
  readonly root: string
  readonly projectId: string | undefined
  readonly authzVersion: string | undefined
  readonly #session: boolean
  readonly #controller = new AbortController()
  readonly #fetch: typeof globalThis.fetch
  readonly #denied: (e: APIError) => void
  #token: string
  #csrf: string | undefined
  get signal() {
    return this.#controller.signal
  }

  constructor(token: string, options: Connection, denied: (e: APIError) => void) {
    this.root = serverRoot(options.baseUrl)
    this.#token = token ? validate(bearerSchema, token) : ""
    this.#session = options.session ?? false
    this.#csrf = options.csrfToken
    if (this.#session && (token || !globalThis.location))
      throw new TypeError("Expected browser session only")
    if (options.projectId !== undefined) this.projectId = validate(resourceId, options.projectId)
    this.authzVersion = options.authzVersion
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#denied = denied
  }

  close(reason?: unknown) {
    this.#token = ""
    this.#csrf = undefined
    this.#controller.abort(reason)
  }

  async request<T>(
    path: string,
    options: Exchange,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    const signal = combine(this.signal, options.signal)
    signal.throwIfAborted()
    const write = options.method === "POST" || options.method === "PUT"
    const headers = new Headers(options.headers)
    if (!options.anonymous) {
      if (this.#token) headers.set("Authorization", `Bearer ${this.#token}`)
      else if (!this.#session) throw new TypeError("Missing credential")
      if (this.projectId && path.startsWith("/v1/")) headers.set("X-Sandbox-Project", this.projectId)
      if (this.#session && write) {
        if (!this.#csrf) throw new TypeError("Missing CSRF token")
        headers.set("X-CSRF-Token", this.#csrf)
      }
    }
    if (write) {
      headers.set(
        "Content-Type",
        options.data instanceof Blob ? "application/octet-stream" : "application/json",
      )
      if (!globalThis.location) headers.set("Origin", new URL(this.root).origin)
    }
    const deadline = timeout(signal, options.timeoutMs ?? 15000)
    const fetcher = this.#fetch
    const send = async () => {
      const response = await fetcher(this.root + path, {
        cache: "no-store",
        redirect: "error",
        referrerPolicy: write && !options.anonymous ? "same-origin" : "no-referrer",
        mode: "same-origin",
        credentials: this.#session && !options.anonymous ? "same-origin" : "omit",
        signal: deadline.signal,
        method: options.method ?? "GET",
        headers,
        ...(options.data === undefined ? {} : { body: options.data }),
      })
      deadline.signal.throwIfAborted()
      if (response.redirected) throw new APIError(502, "invalid_response")
      const safeId = (id: string | null | undefined) =>
        id && resourceId.safeParse(id).success && !(this.#token && id.includes(this.#token))
          ? id
          : undefined
      const operationId = safeId(response.headers.get("X-Operation-Id"))
      if (operationId) options.onReceipt?.(operationId)
      if (!response.ok) {
        const problem = errorSchema.safeParse(await json(response, 65536).catch(() => undefined))
        deadline.signal.throwIfAborted()
        const code = problem.success ? problem.data.error.code : "http_error"
        const id = operationId ?? (problem.success ? safeId(problem.data.operationId) : undefined)
        if (id && !operationId) options.onReceipt?.(id)
        const error = new APIError(
          response.status,
          options.anonymous
            ? "pairing_failed"
            : this.#token && code.includes(this.#token)
              ? "http_error"
              : code,
          options.anonymous ? undefined : id,
          retryAfter(response.headers.get("Retry-After")),
        )
        if (!options.anonymous && [401, 403].includes(error.status)) this.#denied(error)
        throw error
      }
      return consume(response)
    }
    try {
      return await cancellable(send(), deadline.signal)
    } catch (error) {
      if (deadline.signal.aborted) throw deadline.signal.reason
      if (error instanceof APIError) throw error
      // Never surface network errors that might contain the URL, body or headers.
      throw new APIError(0, "transport_error")
    } finally {
      deadline.clear()
    }
  }

  get<T>(path: string, schema: Parser<T>, options: RequestOptions = {}): Promise<T> {
    return this.request(path, options, async (response) => {
      if (response.status !== 200) throw new APIError(502, "invalid_response")
      return body(response, schema)
    })
  }

  binary(path: string, options: RequestOptions = {}) {
    return this.request(path, { ...options, timeoutMs: 120000 }, async (response) => {
      if (response.status !== 200 || contentType(response) !== "application/octet-stream") {
        await response.body?.cancel()
        throw new APIError(502, "invalid_response")
      }
      const blob = await response.blob()
      const length = response.headers.get("Content-Length")
      if (length !== null && !response.headers.has("Content-Encoding") && Number(length) !== blob.size)
        throw new APIError(502, "incomplete_download")
      return { blob, etag: response.headers.get("ETag") }
    })
  }
}
