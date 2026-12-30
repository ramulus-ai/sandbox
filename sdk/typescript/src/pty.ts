// SPDX-License-Identifier: Apache-2.0

import {
  controlAckSchema,
  controlRequest,
  count,
  type Info,
  ptyFrameSchema,
  sizeRequest,
  streamRequest,
  ticketSchema,
  utf8,
} from "@sandbox/contracts"
import type { Receipts } from "./receipts.js"
import { lines, parseFrame } from "./stream.js"
import { frameBytes } from "./terminal.js"
import {
  APIError,
  body,
  cancellable,
  combine,
  decode,
  type RequestOptions,
  segment,
  type Transport,
  validate,
} from "./transport.js"

export interface PtyOptions extends RequestOptions {
  cols: number
  rows: number
  cursor?: number
  onData: (bytes: Uint8Array, frame: { cursor: number; truncated: boolean }) => void | Promise<void>
}
export interface PtySession {
  readonly cursor: number
  readonly closed: Promise<{ reason: string; cursor: number }>
  input(value: string | Uint8Array): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  close(): void
}

type Command = { type: "input"; data: string } | { type: "resize"; cols: number; rows: number }

export async function openPty(
  http: Transport,
  receipts: Receipts,
  id: string,
  options: PtyOptions,
  guard: (info: Info) => void,
): Promise<PtySession> {
  const path = `/v1/jobs/${segment(id)}/pty-sessions`
  const size = validate(sizeRequest, { cols: options.cols, rows: options.rows })
  let cursor = validate(count, options.cursor ?? 0)
  const local = new AbortController()
  const parent = combine(http.signal, options.signal)
  const signal = combine(parent, local.signal)
  const grant = await receipts.submit(
    {
      path,
      kind: "pty",
      action: "pty.create",
      status: 201,
      data: JSON.stringify(size),
      schema: ticketSchema,
      resourceId: id,
      guard,
    },
    { signal },
  )
  if (Date.parse(grant.expiresAt) <= Date.now()) throw new APIError(410, "ticket_expired")
  const session = `${path}/${segment(grant.sessionId)}`
  const response = await http.request(
    `${session}/stream`,
    {
      method: "POST",
      data: JSON.stringify(validate(streamRequest, { ticket: grant.ticket, cursor })),
      signal,
    },
    async (response) => response,
  )
  const stream = lines(response, "application/x-ndjson", signal)
  let control: string
  try {
    const first = await stream.next()
    if (first.done) throw new APIError(502, "missing_ready")
    const ready = decode(ptyFrameSchema, parseFrame(first.value))
    if (ready.type !== "ready") throw new APIError(502, "missing_ready")
    control = ready.control
  } catch (error) {
    local.abort()
    await stream.return(undefined)
    throw error
  }
  let seq = 1,
    queued = 0
  let tail = Promise.resolve()
  const send = (command: Command): Promise<void> => {
    if (signal.aborted) return Promise.reject(new APIError(409, "pty_closed"))
    if (queued >= 32) return Promise.reject(new APIError(429, "backpressure"))
    queued++
    const next = tail
      .then(async () => {
        signal.throwIfAborted()
        try {
          const payload = validate(controlRequest, { ...command, seq, control })
          const ack = await http.request(
            `${session}/control`,
            {
              method: "POST",
              data: JSON.stringify(payload),
              signal,
            },
            (response) => body(response, controlAckSchema),
          )
          if (ack.seq !== seq) throw new APIError(502, "invalid_sequence")
          seq++
        } catch (error) {
          // The server explicitly leaves seq unused for backpressure. Every
          // ambiguous transport failure fences the remaining queue instead.
          if (!(error instanceof APIError && error.status === 429)) local.abort()
          throw error
        }
      })
      .finally(() => {
        queued--
      })
    tail = next.catch(() => {})
    return next
  }
  const closed = (async () => {
    try {
      for await (const line of stream) {
        const frame = decode(ptyFrameSchema, parseFrame(line))
        if (frame.type === "closed") return { reason: frame.reason, cursor }
        if (frame.type === "heartbeat") continue
        if (frame.type !== "data") throw new APIError(502, "unexpected_frame")
        const bytes = frameBytes(frame, cursor)
        const written = options.onData(bytes, { cursor: frame.cursor, truncated: frame.truncated })
        if (written) await cancellable(written, signal)
        signal.throwIfAborted()
        cursor = frame.cursor
      }
      throw new APIError(0, "stream_ended")
    } catch (error) {
      if (http.signal.aborted) throw http.signal.reason
      if (signal.aborted) return { reason: "detached", cursor }
      throw error
    } finally {
      control = ""
      local.abort()
    }
  })()
  void closed.catch(() => {})
  return {
    get cursor() {
      return cursor
    },
    closed,
    async input(value) {
      const bytes = typeof value === "string" ? new TextEncoder().encode(validate(utf8, value)) : value
      if (!bytes.length || bytes.length > 4096) throw new RangeError("Expected 1-4096 bytes")
      return send({ type: "input", data: btoa(String.fromCharCode(...bytes)) })
    },
    async resize(cols, rows) {
      return send({ type: "resize", ...validate(sizeRequest, { cols, rows }) })
    },
    close() {
      local.abort()
    },
  }
}
