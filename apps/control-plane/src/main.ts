// SPDX-License-Identifier: AGPL-3.0-only

import { once } from "node:events"
import { readFile, stat } from "node:fs/promises"
import { createServer } from "node:http"
import { isIP } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { getRequestListener } from "@hono/node-server"
import { createNodeServer, installScheduler, Scheduler, SchedulerTx } from "@sandbox/control"
import type { Pool } from "pg"
import { z } from "zod"
import { ready } from "./database.ts"
import {
  connect,
  createApp,
  deliverAudit,
  migrate,
  Problem,
  projectReaders,
  provider,
  provision,
  syncDirectory,
  transaction,
} from "./index.ts"
import { provisionNode } from "./provision.ts"

function required(key: string) {
  const value = process.env[key]
  if (!value) throw new Error(`Missing ${key}`)
  return value
}

async function privateFile(file: string) {
  const info = await stat(file)
  if (!info.isFile() || info.mode & 0o077 || info.size > 1048576)
    throw new Error("Invalid private configuration file")
  return (await readFile(file, "utf8")).trim()
}

async function stdin(): Promise<unknown> {
  let data = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) {
    data += chunk
    if (data.length > 65536) throw new Error("Configuration too large")
  }
  return JSON.parse(data)
}

async function reconcile(pool: Pool, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await transaction(pool, async (db) => new SchedulerTx(db).sweep(100))
    } catch {
      console.error("Scheduler reconciliation failed")
    }
    await delay(5000, undefined, { signal }).catch(() => {})
  }
}

async function nodeTransport(pool: Pool) {
  const keys = ["BIND", "PORT", "CA_FILE", "CERT_FILE", "KEY_FILE"]
  if (!keys.some((key) => process.env[`SANDBOX_NODE_${key}`] !== undefined)) return
  const bind = required("SANDBOX_NODE_BIND")
  if (!isIP(bind)) throw new Error("Node listener needs an explicit IP address")
  const port = z.coerce.number().int().min(1).max(65535).parse(required("SANDBOX_NODE_PORT"))
  const ca = await readFile(required("SANDBOX_NODE_CA_FILE"))
  const cert = await readFile(required("SANDBOX_NODE_CERT_FILE"))
  const key = await privateFile(required("SANDBOX_NODE_KEY_FILE"))
  const server = createNodeServer(new Scheduler(pool), { ca, cert, key })
  return { server, port, bind }
}

async function serve(pool: Pool) {
  const origin = required("SANDBOX_ORIGIN")
  const port = z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .parse(process.env.SANDBOX_PORT ?? 7461)
  const issuer = process.env.SANDBOX_OIDC_ISSUER
  const readerFile = process.env.SANDBOX_READERS_FILE
  const uiDir = process.env.SANDBOX_UI_DIR
  const sourceArchive = process.env.SANDBOX_SOURCE_ARCHIVE
  const shutdown = new AbortController()
  const app = await createApp({
    pool,
    origin,
    shutdown: shutdown.signal,
    queue: (db) => new SchedulerTx(db),
    ...(issuer
      ? {
          identity: provider(
            issuer,
            process.env.SANDBOX_OIDC_NAME ?? "OpenID Connect",
            required("SANDBOX_OIDC_CLIENT_ID"),
            await privateFile(required("SANDBOX_OIDC_CLIENT_SECRET_FILE")),
          ),
        }
      : {}),
    ...(readerFile
      ? { readers: projectReaders(JSON.parse(await privateFile(readerFile)), origin) }
      : {}),
    ...(uiDir ? { uiDir } : {}),
    ...(sourceArchive ? { sourceArchive } : {}),
  })
  await ready(pool)
  const server = createServer(
    getRequestListener(app.fetch, {
      overrideGlobalObjects: false,
      errorHandler: () => new Response(null, { status: 500 }),
    }),
  )
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  server.keepAliveTimeout = 5000
  server.maxConnections = 1024
  const nodes = await nodeTransport(pool)
  const listeners = nodes ? [server, nodes.server] : [server]
  const stop = () => shutdown.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  let worker: Promise<void> | undefined
  try {
    if (nodes) {
      nodes.server.listen(nodes.port, nodes.bind)
      await once(nodes.server, "listening")
    }
    server.listen(port, "127.0.0.1")
    await once(server, "listening")
    worker = reconcile(pool, shutdown.signal)
    if (!shutdown.signal.aborted) {
      await Promise.race([
        once(shutdown.signal, "abort"),
        ...listeners.map((listener) => once(listener, "close")),
      ])
    }
  } finally {
    stop()
    const deadline = setTimeout(() => {
      for (const listener of listeners) listener.closeAllConnections()
    }, 10000)
    deadline.unref()
    await Promise.all(
      listeners
        .filter((listener) => listener.listening)
        .map((listener) => new Promise<void>((resolve) => listener.close(() => resolve()))),
    )
    clearTimeout(deadline)
    await worker
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  }
}

async function main() {
  const pool = connect(required("SANDBOX_DATABASE_URL"))
  try {
    switch (process.argv[2]) {
      case "migrate":
        return await migrate(pool, installScheduler)
      case "serve":
        return await serve(pool)
      case "provision": {
        const value = await stdin()
        return await transaction(pool, (db) => provision(db, new SchedulerTx(db), value))
      }
      case "provision-node": {
        const value = await stdin()
        return await transaction(pool, (db) => provisionNode(db, new SchedulerTx(db), value))
      }
      case "sync-directory": {
        const value = await stdin()
        return await transaction(pool, (db) => syncDirectory(db, value))
      }
      case "deliver-audit": {
        const archiveUrl = required("SANDBOX_ARCHIVE_DATABASE_URL")
        if (archiveUrl === process.env.SANDBOX_DATABASE_URL)
          throw new Error("Use independent audit storage")
        const archive = connect(archiveUrl)
        try {
          const count = await deliverAudit(pool, archive)
          console.log("Audit records delivered", count)
        } finally {
          await archive.end()
        }
        return
      }
      default:
        throw new Error("Unknown operation")
    }
  } finally {
    await pool.end()
  }
}

main().catch((error) => {
  console.error(
    "Control plane operation failed",
    error instanceof Problem ? error.code : "check_configuration_and_database",
  )
  process.exitCode = 1
})
