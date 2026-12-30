// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import type { PoolClient } from "pg"
import { type Actor, canUseVolume, type Permission, type Scope } from "./access.ts"
import { audit } from "./audit.ts"
import { found, hash, id, key, Problem, requireAccess } from "./common.ts"

export interface Mutation {
  resourceId: string
  projectId?: string
  status?: number
  value: object
  token?: string
}

interface Prior {
  operation_id: string
  fingerprint: string
  status: number
  project_id: string
  response: Record<string, unknown>
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v))
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    return v
  })
}

export async function command(
  db: PoolClient,
  actor: Actor,
  scope: Scope | undefined,
  organizationId: string,
  request: Request,
  action: string,
  body: unknown,
  execute: (operationId: string, operationKey: string) => Promise<Mutation>,
) {
  const parsedKey = key.safeParse(request.headers.get("idempotency-key"))
  if (!parsedKey.success) throw new Problem(400, "invalid_key")
  const keyHash = hash(parsedKey.data)
  const fingerprint = hash(
    canonical([
      action,
      request.method,
      new URL(request.url).pathname,
      request.headers.get("if-match"),
      body,
    ]),
  )
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [
    `${actor.credentialId}/${keyHash}`,
  ])
  const { rows } = await db.query<Prior>(
    "SELECT operation_id,fingerprint,status,project_id,response FROM cp_receipts WHERE credential_id=$1 AND key_hash=$2",
    [actor.credentialId, keyHash],
  )
  const previous = rows[0]
  if (previous) {
    if (previous.fingerprint !== fingerprint || (scope && previous.project_id !== scope.projectId))
      throw new Problem(409, "key_conflict")
    if (scope && action.startsWith("run.") && typeof previous.response.volumeId === "string") {
      requireAccess(canUseVolume(scope, previous.response.volumeId))
    }
    if (!scope) {
      // Creation has no project in its path. Never return a project that the caller lost.
      requireAccess(actor.kind === "user")
      const member = await db.query(
        `SELECT 1 FROM cp_members WHERE project_id=$1
        AND kind='user' AND subject=$2 AND role='project-admin'`,
        [previous.project_id, actor.subject],
      )
      requireAccess(member.rowCount)
    }
    return Response.json(previous.response, {
      status: previous.status,
      headers: { "X-Operation-Id": previous.operation_id, "Idempotency-Replayed": "true" },
    })
  }
  const operationId = randomUUID()
  const result = await execute(operationId, parsedKey.data)
  const projectId = scope?.projectId ?? found(result.projectId)
  const status = result.status ?? 200
  const value = { ...result.value, operationId }
  await db.query(
    `INSERT INTO cp_receipts
    (operation_id,project_id,credential_id,key_hash,fingerprint,action,resource_id,status,response)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      operationId,
      projectId,
      actor.credentialId,
      keyHash,
      fingerprint,
      action,
      result.resourceId,
      status,
      value,
    ],
  )
  await audit(db, {
    organizationId,
    projectId,
    actorId: actor.actorId,
    delegation: actor.credentialId,
    action,
    resourceId: result.resourceId,
    operationId,
    policyVersion: scope?.version ?? "1",
    result: status === 202 ? "accepted" : "completed",
  })
  return Response.json(result.token ? { ...value, token: result.token } : value, {
    status,
    headers: { "X-Operation-Id": operationId },
  })
}

interface Receipt {
  id: string
  action: string
  resourceId: string
  createdAt: Date
  finishedAt: Date
  state: "succeeded"
  volumeId: string | null
}

export async function receipts(db: PoolClient, s: Scope, operationId?: string, operationKey?: string) {
  const { rows } = await db.query<Receipt>(
    `SELECT operation_id AS id,action,resource_id AS "resourceId",
    created_at AS "createdAt",created_at AS "finishedAt",'succeeded' AS state,response->>'volumeId' AS "volumeId"
    FROM cp_receipts WHERE project_id=$1 AND credential_id=$2 AND ($3::text IS NULL OR operation_id=$3)
    AND ($4::text IS NULL OR key_hash=$4) ORDER BY created_at DESC LIMIT 100`,
    [
      s.projectId,
      s.actor.credentialId,
      operationId ? id.parse(operationId) : null,
      operationKey ? hash(key.parse(operationKey)) : null,
    ],
  )
  const items = rows
    .filter((r) => {
      const permission: Permission | undefined = r.action.startsWith("run.")
        ? "runs:read"
        : r.action.startsWith("member.")
          ? "members:manage"
          : r.action.startsWith("account.")
            ? "accounts:manage"
            : r.action.startsWith("policy.")
              ? "policies:manage"
              : r.action.startsWith("node.")
                ? "nodes:manage"
                : r.action.startsWith("audit.")
                  ? "audit:read"
                  : undefined
      return (
        (!permission || s.permissions.includes(permission)) &&
        (!r.volumeId || canUseVolume(s, r.volumeId))
      )
    })
    .map(({ volumeId: _, ...value }) => value)
  return operationId || operationKey ? found(items[0]) : { items }
}
