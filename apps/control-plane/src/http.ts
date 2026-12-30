// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import type { Context, Hono } from "hono"
import type { Pool, PoolClient } from "pg"
import {
  type Actor,
  authenticate,
  authorize,
  check,
  type Permission,
  projectContext,
  recent,
  type Scope,
} from "./access.ts"
import type { Assets } from "./assets.ts"
import { audit } from "./audit.ts"
import { jsonBody, Problem } from "./common.ts"
import { transaction } from "./database.ts"
import type { IdentityProvider } from "./identity.ts"
import type { QueueFactory } from "./queue.ts"
import { command, type Mutation } from "./receipts.ts"
import type { ProjectReader } from "./v1.ts"

export interface Options extends Assets {
  pool: Pool
  origin: string
  queue: QueueFactory
  readers?: ReadonlyMap<string, ProjectReader>
  identity?: IdentityProvider
  shutdown?: AbortSignal
}

export function limits() {
  const windows = new Map<string, { until: number; count: number }>()
  return (source: string, maximum: number) => {
    const now = Date.now()
    let window = windows.get(source)
    if (!window || window.until <= now) {
      if (windows.size >= 10000) {
        for (const [k, v] of windows) if (v.until <= now) windows.delete(k)
        if (windows.size >= 10000) throw new Problem(429, "busy")
      }
      window = { until: now + 60000, count: 0 }
      windows.set(source, window)
    }
    if (++window.count > maximum) throw new Problem(429, "rate_limited")
  }
}

interface ContextData {
  c: Context
  db: PoolClient
  s: Scope
  request: Request
}
interface WriteData extends ContextData {
  body: unknown
  operationId: string
  key: string
}

export function endpoints(app: Hono, options: Options, limit: ReturnType<typeof limits>) {
  const { pool, origin } = options
  async function identify(db: PoolClient, request: Request, write = false): Promise<Actor> {
    const actor = await authenticate(db, request, origin, write)
    limit(`actor/${actor.actorId}`, 600)
    return actor
  }
  async function context(c: Context, db: PoolClient, write: boolean) {
    const request = c.req.raw
    const actor = await identify(db, request, write)
    const projectId = projectContext(request, actor, c.req.param("project"))
    return { c, db, request, s: await authorize(db, actor, projectId, write) }
  }

  const base = "/v2/projects/:project"
  function get(
    path: string,
    permission: Permission | null,
    read: (data: ContextData) => Promise<unknown>,
  ) {
    app.get(path.startsWith("/v1/") ? path : base + path, async (c) => {
      const result = await transaction(
        pool,
        async (db) => {
          const data = await context(c, db, false)
          if (permission) check(data.s, permission)
          return read(data)
        },
        true,
      )
      return result instanceof Response ? result : Response.json(result)
    })
  }
  function write(
    path: string,
    action: string,
    permission: Permission,
    execute: (data: WriteData) => Promise<Mutation>,
    method: "POST" | "PUT" = "POST",
  ) {
    app.on(method, base + path, async (c) => {
      const body = await jsonBody(c.req.raw)
      const result = await transaction(pool, async (db) => {
        const data = await context(c, db, true)
        const { s, request } = data
        try {
          check(s, permission)
          if (!action.startsWith("run.")) recent(s.actor)
        } catch (error) {
          if (!(error instanceof Problem)) throw error
          await audit(db, {
            organizationId: s.organizationId,
            projectId: s.projectId,
            actorId: s.actor.actorId,
            delegation: s.actor.credentialId,
            operationId: randomUUID(),
            action,
            resourceId: s.projectId,
            result: "denied",
            policyVersion: s.version,
            reason: error.code,
          })
          return error
        }
        return command(db, s.actor, s, s.organizationId, request, action, body, (operationId, key) =>
          execute({ ...data, body, operationId, key }),
        )
      })
      if (result instanceof Problem) throw result
      return result
    })
  }
  return { base, get, write, identify }
}

export type Endpoints = ReturnType<typeof endpoints>
