// SPDX-License-Identifier: AGPL-3.0-only

import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:https"
import { TLSSocket } from "node:tls"
import { z } from "zod"
import { type Completion, type Inventory, requireState, SchedulerError } from "./domain/model.ts"
import type { Scheduler, SchedulerTx } from "./index.ts"
import { authenticateNode, type NodePeer } from "./mtls.ts"
import { completionSchema, digest, id, inventorySchema, parse, revision } from "./validation.ts"

const attempt = { attemptId: id }
const message = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("heartbeat"), inventory: inventorySchema }),
  z.strictObject({ action: z.literal("claim") }),
  z.strictObject({ action: z.literal("orders") }),
  z.strictObject({ action: z.literal("authorizeStart"), ...attempt }),
  z.strictObject({ action: z.literal("started"), ...attempt, jobId: id }),
  z.strictObject({ action: z.literal("renew"), ...attempt }),
  z.strictObject({ action: z.literal("abandon"), ...attempt }),
  z.strictObject({
    action: z.literal("publishVolume"),
    ...attempt,
    generation: revision,
    expected: digest.nullable(),
    head: digest,
  }),
  z.strictObject({ action: z.literal("finish"), ...attempt, completion: completionSchema }),
])

async function dispatch(tx: SchedulerTx, peer: NodePeer, m: z.output<typeof message>): Promise<unknown> {
  switch (m.action) {
    case "heartbeat":
      return tx.heartbeat(peer, m.inventory as Inventory)
    case "claim":
      return tx.claim(peer)
    case "orders":
      return tx.orders(peer)
    case "authorizeStart":
      return tx.authorizeStart(peer, m.attemptId)
    case "started": {
      // Only the value of a successful report is extensible on v1 nodes.
      // Leave grants, envelopes and the public run projection unchanged.
      const reply = await tx.started(peer, m.attemptId, m.jobId)
      return reply.accepted
        ? { ...reply, value: { ...reply.value, supportsExecutionStart: true } }
        : reply
    }
    case "renew":
      return tx.renew(peer, m.attemptId)
    case "abandon":
      return tx.abandon(peer, m.attemptId)
    case "publishVolume":
      return tx.publishVolume(peer, m.attemptId, m.generation, m.expected, m.head)
    case "finish":
      return tx.finish(peer, m.attemptId, m.completion as Completion)
  }
}

async function body(req: IncomingMessage) {
  requireState(req.method === "POST" && req.url === "/node/v1", 404, "not_found")
  requireState(
    req.headers["content-type"]?.split(";")[0]?.trim() === "application/json" &&
      !req.headers["content-encoding"],
    415,
    "expected_json",
  )
  const max = 1024 * 1024
  requireState(Number(req.headers["content-length"] ?? 0) <= max, 413, "body_too_large")
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    requireState(size <= max, 413, "body_too_large")
    chunks.push(chunk)
  }
  try {
    return parse(
      message,
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
    )
  } catch {
    throw new SchedulerError(400, "invalid_request")
  }
}

async function handle(scheduler: Scheduler, req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Content-Type", "application/json")
  try {
    requireState(req.socket instanceof TLSSocket, 401, "mtls_required")
    const peer = authenticateNode(req.socket)
    const m = await body(req)
    // A lost reply can never roll back a durable handoff. The command stays
    // out of the outbox, generic receipts, logs and subsequent orders.
    const result = await scheduler.transaction((tx) => dispatch(tx, peer, m))
    res.end(JSON.stringify({ result }))
  } catch (e) {
    const failure = e instanceof SchedulerError ? e : new SchedulerError(503, "unknown_outcome")
    res.statusCode = failure.status
    if (!req.complete) res.setHeader("Connection", "close")
    res.end(JSON.stringify({ error: { code: failure.code } }))
  }
}

export interface NodeTls {
  ca: string | Buffer
  cert: string | Buffer
  key: string | Buffer
}

// The composition root owns bind address, key access, listener shutdown and
// the pg pool. Keep this endpoint separate from every user-facing route.
export function createNodeServer(scheduler: Scheduler, tls: NodeTls) {
  const server = createServer(
    {
      ca: tls.ca,
      cert: tls.cert,
      key: tls.key,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      handshakeTimeout: 5000,
      headersTimeout: 5000,
      requestTimeout: 10000,
      keepAliveTimeout: 10000,
      maxHeaderSize: 8192,
    },
    (req, res) => {
      void handle(scheduler, req, res).catch(() => res.destroy())
    },
  )
  server.setTimeout(15000)
  server.maxConnections = 256
  server.maxRequestsPerSocket = 1000
  return server
}
