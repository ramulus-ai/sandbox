// SPDX-License-Identifier: Apache-2.0

import { APIError, cancellable, contentType, timeout } from "./transport.js"

// Keep backpressure all the way to fetch. The consumer awaits each frame
// before another read. A proxy cannot accumulate an unbounded partial line.
export async function* lines(response: Response, mime: string, signal: AbortSignal, max = 131072) {
  if (response.status !== 200 || !response.body || contentType(response) !== mime) {
    await response.body?.cancel()
    throw new APIError(502, "invalid_stream")
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let partial = ""
  try {
    for (;;) {
      const idle = timeout(signal, 45000)
      try {
        const chunk = await cancellable(reader.read(), idle.signal)
        if (chunk.done) {
          partial += decoder.decode()
          if (partial) throw new APIError(502, "incomplete_frame")
          return
        }
        partial += decoder.decode(chunk.value, { stream: true })
      } finally {
        idle.clear()
      }
      let start = 0
      for (let i = 0; i < partial.length; i++) {
        if (i - start > max) throw new APIError(502, "frame_overflow")
        const c = partial[i]
        if (c !== "\n" && c !== "\r") continue
        if (c === "\r" && i === partial.length - 1) break
        signal.throwIfAborted()
        yield partial.slice(start, i)
        if (c === "\r" && partial[i + 1] === "\n") i++
        start = i + 1
      }
      partial = partial.slice(start)
      if (partial.length > max) throw new APIError(502, "frame_overflow")
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof APIError) throw error
    throw new APIError(502, "incomplete_frame")
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
export function parseFrame(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new APIError(502, "invalid_frame")
  }
}
