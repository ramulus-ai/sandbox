// SPDX-License-Identifier: AGPL-3.0-only
import { SchedulerError } from "@sandbox/control"
import { Hono } from "hono"
import { cookie, listProjects, sessionCookie } from "./access.ts"
import { contentPolicy, mountAssets } from "./assets.ts"
import { auditPage } from "./audit.ts"
import {
  empty,
  id,
  jsonBody,
  Problem,
  paging,
  params,
  precondition,
  requireAccess,
  responseError,
} from "./common.ts"
import { ready, transaction } from "./database.ts"
import { events } from "./events.ts"
import { endpoints, limits, type Options } from "./http.ts"
import { clearSession, finishLogin, https, startLogin } from "./identity.ts"
import { account, createProject, listBindings, member } from "./management.ts"
import {
  cancel,
  getRun,
  nodeImpact,
  nodesPage,
  projection,
  runsPage,
  submit,
  updatePolicy,
} from "./queue.ts"
import { mountTransfers, transferReceipts } from "./transfers.ts"
import { usageWindows } from "./usage.ts"
import { compatibility } from "./v1.ts"

export async function createApp(options: Options & { transfersFile?: string }) {
  const { pool, identity, queue, origin } = options
  if (https(origin).origin !== origin) throw new Error("Specify the public HTTPS origin without a path")
  const app = new Hono()
  const shutdown = options.shutdown ?? new AbortController().signal
  const limit = limits()
  const { base, get, write, identify } = endpoints(app, options, limit)
  app.onError((error) =>
    responseError(error instanceof SchedulerError ? new Problem(error.status, error.code) : error),
  )
  app.notFound(() => responseError(new Problem(404, "not_found")))
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store")
    c.header("Content-Security-Policy", contentPolicy())
    c.header("X-Content-Type-Options", "nosniff")
    c.header("X-Frame-Options", "DENY")
    c.header("Referrer-Policy", "no-referrer")
    c.header("Cross-Origin-Resource-Policy", "same-origin")
    if (options.sourceArchive) c.header("Link", '</source.tar.gz>; rel="source"')
    if (shutdown.aborted) throw new Problem(503, "draining")
    if (new URL(c.req.url).host !== new URL(origin).host) throw new Problem(400, "invalid_host")
    const remote =
      (c.env as { incoming?: { socket: { remoteAddress?: string } } } | undefined)?.incoming?.socket
        .remoteAddress ?? "local"
    limit(`client/${remote}`, 3000)
    if (c.req.path.startsWith("/auth/oidc/")) limit(`challenge/${remote}`, 60)
    await next()
  })
  await mountAssets(app, options)
  app.get("/healthz", (c) => c.json({ ok: true }))
  app.get("/readyz", async (c) => {
    await ready(pool)
    return c.json({ ok: true })
  })

  const providers = identity ? [{ type: "oidc", name: identity.name }] : []
  app.get("/auth/session", async (c) => {
    const request = c.req.raw
    if (!request.headers.has("authorization") && cookie(request, sessionCookie) === undefined)
      return c.json({ authenticated: false, providers })
    try {
      const actor = await transaction(pool, (db) => identify(db, request), true)
      return c.json({
        authenticated: true,
        providers,
        credentialId: actor.credentialId,
        expiresAt: actor.expiresAt,
        serverTime: actor.kind === "user" ? actor.serverTime : undefined,
        ...(actor.kind === "user"
          ? { subject: actor.subject, csrfToken: actor.csrf, recent: actor.recent }
          : { projectId: actor.projectId }),
      })
    } catch (error) {
      if (
        error instanceof Problem &&
        error.status === 401 &&
        error.code !== "session_changed" &&
        !request.headers.has("authorization")
      ) {
        c.header("Set-Cookie", clearSession)
        return c.json({ authenticated: false, providers })
      }
      throw error
    }
  })
  if (identity) {
    app.get("/auth/oidc/start", (c) => startLogin(pool, identity, origin, c.req.raw))
    app.get("/auth/oidc/callback", (c) => finishLogin(pool, identity, origin, c.req.raw))
  }
  app.post("/auth/logout", async (c) => {
    empty.parse(await jsonBody(c.req.raw))
    await transaction(pool, async (db) => {
      const actor = await identify(db, c.req.raw, true)
      requireAccess(actor.kind === "user")
      await db.query("DELETE FROM cp_sessions WHERE credential_id=$1", [actor.credentialId])
    })
    c.header("Set-Cookie", clearSession)
    return c.json({ authenticated: false })
  })

  app.get("/v2/projects", async (c) =>
    Response.json(
      await transaction(
        pool,
        async (db) => listProjects(db, await identify(db, c.req.raw), paging.parse(params(c.req.raw))),
        true,
      ),
    ),
  )
  app.post("/v2/projects", async (c) => {
    const body = await jsonBody(c.req.raw)
    return transaction(pool, async (db) =>
      createProject(db, await identify(db, c.req.raw, true), c.req.raw, body),
    )
  })
  get("/members", "members:manage", ({ db, s, request }) =>
    listBindings(db, s.projectId, paging.parse(params(request)), false),
  )
  write("/members", "member.add", "members:manage", ({ db, s, body }) => member(db, s, "add", body))
  write(
    "/members/:id",
    "member.update",
    "members:manage",
    ({ db, s, body, c, request }) =>
      member(db, s, "update", body, c.req.param("id"), precondition(request)),
    "PUT",
  )
  write("/members/:id/remove", "member.remove", "members:manage", ({ db, s, body, c, request }) =>
    member(db, s, "remove", body, c.req.param("id"), precondition(request)),
  )

  get("/service-accounts", "accounts:manage", ({ db, s, request }) =>
    listBindings(db, s.projectId, paging.parse(params(request)), true),
  )
  write("/service-accounts", "account.issue", "accounts:manage", ({ db, s, body }) =>
    account(db, s, "issue", body),
  )
  for (const action of ["rotate", "revoke"] as const) {
    write(
      `/service-accounts/:id/${action}`,
      `account.${action}`,
      "accounts:manage",
      ({ db, s, body, c, request }) =>
        account(db, s, action, body, c.req.param("id"), precondition(request)),
    )
  }

  const auditParams = paging.extend({ operationId: id.optional() })
  get("/audit", "audit:read", ({ db, s, request }) => {
    const page = auditParams.parse(params(request))
    return auditPage(db, s.projectId, page, page.operationId)
  })
  write("/audit/export", "audit.export", "audit:export", async ({ db, s, body }) => {
    const page = auditParams.parse(body)
    const value = await auditPage(db, s.projectId, page, page.operationId)
    return { value, resourceId: s.projectId }
  })
  get("/policies", "policies:manage", async ({ db, s }) => ({
    revision: s.revision,
    policy: await queue(db).policy(s.projectId),
  }))
  write(
    "/policies",
    "policy.update",
    "policies:manage",
    ({ db, s, body, request }) => updatePolicy(db, queue(db), s, body, precondition(request)),
    "PUT",
  )
  get("/nodes", "nodes:read", ({ db, s, request }) =>
    nodesPage(queue(db), s, paging.parse(params(request))),
  )
  get("/nodes/:id/impact", "nodes:manage", async ({ db, s, c }) =>
    c.json(await nodeImpact(db, queue(db), s, id.parse(c.req.param("id")))),
  )
  write("/nodes/:id/drain", "node.drain", "nodes:manage", async ({ db, s, body, request, c }) => {
    empty.parse(body)
    const nodeId = id.parse(c.req.param("id"))
    const value = await queue(db).drain(s.projectId, nodeId, precondition(request))
    return { value, resourceId: nodeId }
  })
  usageWindows(get, queue)
  get("/usage", "usage:read", ({ db, s }) => queue(db).usage(s.projectId))
  get("/runs", "runs:read", ({ db, s, request }) =>
    runsPage(db, queue(db), s, paging.parse(params(request))),
  )
  get("/runs/:id", "runs:read", ({ db, s, c }) => getRun(queue(db), s, id.parse(c.req.param("id"))))
  write("/runs", "run.submit", "runs:submit", ({ db, s, body, operationId, key }) =>
    submit(queue(db), s, body, operationId, key),
  )
  write(
    "/runs/:id/cancel",
    "run.cancel",
    "runs:cancel",
    ({ db, s, body, operationId, key, c, request }) => {
      empty.parse(body)
      return cancel(queue(db), s, id.parse(c.req.param("id")), precondition(request), operationId, key)
    },
  )

  await mountTransfers(app, options, { base, identify })
  for (const prefix of ["", "/v1"]) {
    get(`${prefix}/operations`, null, ({ db, s }) => transferReceipts(db, s))
    get(`${prefix}/operations/:id`, null, ({ db, s, c }) => transferReceipts(db, s, c.req.param("id")))
    get(`${prefix}/operations/by-key/:key`, null, ({ db, s, c }) =>
      transferReceipts(db, s, undefined, c.req.param("key")),
    )
  }
  get("/projection", "events:read", ({ db, s }) => projection(db, queue(db), s))
  app.get(`${base}/events`, (c) =>
    events(pool, queue, origin, identify, c.req.raw, id.parse(c.req.param("project")), shutdown),
  )
  compatibility(app, options, { get, identify, write, base })
  return app
}
