// SPDX-License-Identifier: AGPL-3.0-only

import { setTimeout as delay } from "node:timers/promises"
import type { Pool } from "pg"
import { z } from "zod"
import { authenticate, authorize, check, projectContext } from "./access.ts"
import { Problem, params } from "./common.ts"
import { transaction } from "./database.ts"
import type { Endpoints } from "./http.ts"
import { type Change, type QueueFactory, visibleEvent } from "./queue.ts"

interface Watermark {
  cursor: string
  visible: string
  version?: string
}

const limit = 64
const validCursor = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[\x21-\x7e]+$/)

export async function events(
  pool: Pool,
  queue: QueueFactory,
  origin: string,
  identify: Endpoints["identify"],
  request: Request,
  projectId: string,
  shutdown: AbortSignal,
) {
  const { poll } = z.strictObject({ poll: z.literal("1").optional() }).parse(params(request))
  const initial = validCursor.safeParse(request.headers.get("last-event-id"))
  if (!initial.success) throw new Problem(410, "snapshot_required")
  // Each read gets a fresh transaction. No connection is checked out while the
  // browser is idle. Keep private progress separate from the last visible ID.
  const read = async (watermark: Watermark) => {
    // Stop the channel on a stalled pool or a stalled authorization check.
    const abort = new AbortController()
    const timeout = delay(3000, undefined, { signal: abort.signal }).then(() => {
      abort.abort()
      throw new Problem(503, "state_unavailable")
    })
    const batch = transaction(
      pool,
      async (db) => {
        await db.query("SET LOCAL statement_timeout='1500ms'")
        const actor = watermark.version
          ? await authenticate(db, request, origin)
          : await identify(db, request)
        const scope = await authorize(db, actor, projectContext(request, actor, projectId))
        check(scope, "events:read")
        if (watermark.version && watermark.version !== scope.authzVersion)
          throw new Problem(410, "permission_changed")
        const q = queue(db)
        const rows = await q.events(projectId, scope.authzVersion, watermark.cursor, limit)
        const items: Change[] = []
        let { cursor, visible } = watermark
        if (rows.length > limit) throw new Problem(410, "event_overflow")
        for (const change of rows) {
          abort.signal.throwIfAborted()
          if (change.id === cursor) continue
          if (
            change.projectId !== scope.projectId ||
            change.authzVersion !== scope.authzVersion ||
            change.previous !== cursor ||
            !validCursor.safeParse(change.id).success
          )
            throw new Problem(410, "event_gap")
          cursor = change.id
          if (!(await visibleEvent(q, scope, change))) continue
          const { id, entity, resourceId, kind, revision } = change
          items.push({
            id,
            previous: visible,
            projectId,
            authzVersion: scope.authzVersion,
            entity,
            resourceId,
            kind,
            revision,
          })
          visible = id
        }
        return {
          items,
          next: { cursor, visible, version: scope.authzVersion },
          more: rows.length === limit,
        }
      },
      true,
    )

    try {
      return await Promise.race([batch, timeout])
    } finally {
      abort.abort()
    }
  }

  let batch = await read({ cursor: initial.data, visible: initial.data })
  if (poll)
    return Response.json(
      { items: batch.items, cursor: batch.next.cursor, more: batch.more },
      { headers: { "Retry-After": "2" } },
    )
  const stop = new AbortController()
  const signal = AbortSignal.any([request.signal, shutdown, stop.signal])
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>(
    {
      async start(controller) {
        let heartbeat = Date.now()
        const close = () => {
          try {
            controller.close()
          } catch {
            /* The reader canceled first. */
          }
        }
        if (signal.aborted) return close()
        signal.addEventListener("abort", close, { once: true })
        try {
          controller.enqueue(encoder.encode(": connected\nretry: 2000\n\n"))
          while (!signal.aborted) {
            if (batch.items.length) {
              const text = batch.items
                .map((item) => `id: ${item.id}\nevent: change\ndata: ${JSON.stringify(item)}\n\n`)
                .join("")
              controller.enqueue(encoder.encode(text))
            } else if (Date.now() - heartbeat >= 15000) {
              controller.enqueue(encoder.encode(": heartbeat\n\n"))
              heartbeat = Date.now()
            }
            if ((controller.desiredSize ?? 0) <= 0) throw new Problem(410, "slow_consumer")
            await delay(batch.more ? 25 : 1000, undefined, { signal })
            batch = await read(batch.next)
          }
        } catch (error) {
          if (!signal.aborted) {
            const code =
              error instanceof Problem && [401, 403, 404].includes(error.status)
                ? "unauthorized"
                : "snapshot_required"
            controller.enqueue(encoder.encode(`event: reset\ndata: ${JSON.stringify({ code })}\n\n`))
          }
        } finally {
          signal.removeEventListener("abort", close)
          if (!signal.aborted) close()
        }
      },
      cancel() {
        stop.abort()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 131072 }),
  )
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    },
  })
}
