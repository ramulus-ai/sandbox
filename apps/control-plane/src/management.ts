// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import type { PoolClient } from "pg"
import { z } from "zod"
import { type Actor, machinePermissions, recent, roles, type Scope } from "./access.ts"
import {
  empty,
  found,
  hash,
  id,
  match,
  name,
  type Page,
  Problem,
  page,
  requireAccess,
  secret,
  subject,
  volumes,
} from "./common.ts"
import { command, type Mutation } from "./receipts.ts"

const roleInput = z.strictObject({ role: roles, volumeIds: volumes })
const memberInput = roleInput.extend({ kind: z.enum(["user", "group"]), subject })
const ttl = z.number().int().min(60).max(2592000)
const serviceInput = z.strictObject({
  name,
  permissions: z
    .array(machinePermissions)
    .min(1)
    .max(5)
    .refine((xs) => new Set(xs).size === xs.length),
  volumeIds: volumes,
  ttlSeconds: ttl,
})
const memberFields = `id,kind,subject,role,volume_ids AS "volumeIds",revision`
const accountFields = `id,name,permissions,volume_ids AS "volumeIds",expires_at AS "expiresAt",revoked_at AS "revokedAt",revision`
type Member = z.infer<typeof memberInput> & { id: string; revision: string }
interface Account {
  id: string
  revision: string
  revokedAt: Date | null
}

export async function createProject(db: PoolClient, actor: Actor, request: Request, body: unknown) {
  recent(actor)
  const input = z.strictObject({ organizationId: id, name }).parse(body)
  const owner = await db.query(
    `SELECT 1 FROM cp_organizations WHERE organization_id=$1 AND issuer=$2
    AND owner_subject=$3 FOR SHARE`,
    [input.organizationId, actor.issuer, actor.subject],
  )
  requireAccess(owner.rowCount)
  return command(
    db,
    actor,
    undefined,
    input.organizationId,
    request,
    "project.create",
    input,
    async () => {
      const projectId = randomUUID()
      await db.query("INSERT INTO cp_projects(project_id,organization_id,name) VALUES ($1,$2,$3)", [
        projectId,
        input.organizationId,
        input.name,
      ])
      await db.query(
        `INSERT INTO cp_members(id,project_id,kind,subject,role)
      VALUES ($1,$2,'user',$3,'project-admin')`,
        [randomUUID(), projectId, actor.subject],
      )
      return {
        status: 201,
        projectId,
        resourceId: projectId,
        value: { ...input, projectId, revision: "1" },
      }
    },
  )
}

export async function listBindings(
  db: PoolClient,
  projectId: string,
  { cursor, limit }: Page,
  accounts: boolean,
) {
  const { rows } = await db.query<{ id: string }>(
    `SELECT ${accounts ? accountFields : memberFields}
    FROM ${accounts ? "cp_accounts" : "cp_members"} WHERE project_id=$1 AND id>$2 ORDER BY id LIMIT $3`,
    [projectId, cursor ?? "", limit + 1],
  )
  return page(rows, limit, (item) => item.id)
}

async function changed(db: PoolClient, projectId: string) {
  await db.query("UPDATE cp_projects SET authz_version=authz_version+1 WHERE project_id=$1", [projectId])
}

export async function member(
  db: PoolClient,
  s: Scope,
  action: "add" | "update" | "remove",
  body: unknown,
  target?: string,
  revision?: string,
): Promise<Mutation> {
  const actor = s.actor
  recent(actor)
  const project = s.projectId
  const previous =
    action === "add"
      ? undefined
      : found(
          (
            await db.query<Member>(
              `SELECT ${memberFields} FROM cp_members WHERE project_id=$1 AND id=$2 FOR UPDATE`,
              [project, id.parse(target)],
            )
          ).rows[0],
        )
  if (previous) match(previous.revision, found(revision))
  const next = previous
    ? action === "update"
      ? { ...previous, ...roleInput.parse(body) }
      : previous
    : memberInput.parse(body)
  // Platform bindings are operator-provisioned. Membership management cannot be
  // used to change the caller's own role or grant infrastructure privileges.
  requireAccess(next.role !== "operator" && previous?.role !== "operator")
  requireAccess(
    next.kind === "user" ? next.subject !== actor.subject : !actor.groups.includes(next.subject),
  )
  if (next.volumeIds.length && !["developer", "data-admin"].includes(next.role))
    throw new Problem(400, "invalid_scope")
  const memberId = previous?.id ?? randomUUID()
  let value: object
  if (action === "remove") {
    empty.parse(body)
    await db.query("DELETE FROM cp_members WHERE project_id=$1 AND id=$2", [project, memberId])
    value = { id: memberId, removed: true }
  } else if (previous) {
    value = found(
      (
        await db.query<Member>(
          `UPDATE cp_members SET role=$3,volume_ids=$4,revision=revision+1
      WHERE project_id=$1 AND id=$2 RETURNING ${memberFields}`,
          [project, memberId, next.role, next.volumeIds],
        )
      ).rows[0],
    )
  } else {
    value = found(
      (
        await db.query<Member>(
          `INSERT INTO cp_members(id,project_id,kind,subject,role,volume_ids)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${memberFields}`,
          [memberId, project, next.kind, next.subject, next.role, next.volumeIds],
        )
      ).rows[0],
    )
  }
  if (previous?.role === "project-admin") {
    const admins = await db.query(
      `SELECT 1 FROM cp_members WHERE project_id=$1 AND kind='user' AND role='project-admin' LIMIT 1`,
      [project],
    )
    if (!admins.rowCount) throw new Problem(409, "last_admin")
  }
  await changed(db, project)
  return { resourceId: memberId, value, status: previous ? 200 : 201 }
}

export async function account(
  db: PoolClient,
  s: Scope,
  action: "issue" | "rotate" | "revoke",
  body: unknown,
  target?: string,
  revision?: string,
): Promise<Mutation> {
  const project = s.projectId
  const accountId = action === "issue" ? randomUUID() : id.parse(target)
  let row: Account | undefined
  const token = action === "revoke" ? undefined : secret()
  if (action === "issue") {
    const input = serviceInput.parse(body)
    if (
      input.permissions.some((p) => ["events:read", "runs:submit", "runs:cancel"].includes(p)) &&
      !input.permissions.includes("runs:read")
    ) {
      throw new Problem(400, "runs_read_required")
    }
    row = (
      await db.query<Account>(
        `INSERT INTO cp_accounts
      (id,project_id,name,permissions,volume_ids,token_hash,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+$7*interval '1 second') RETURNING ${accountFields}`,
        [
          accountId,
          project,
          input.name,
          input.permissions,
          input.volumeIds,
          hash(found(token)),
          input.ttlSeconds,
        ],
      )
    ).rows[0]
  } else {
    const existing = found(
      (
        await db.query<Account>(
          `SELECT ${accountFields} FROM cp_accounts WHERE project_id=$1 AND id=$2 FOR UPDATE`,
          [project, accountId],
        )
      ).rows[0],
    )
    match(existing.revision, found(revision))
    if (existing.revokedAt) throw new Problem(409, "already_revoked")
    if (action === "rotate") {
      const input = z.strictObject({ ttlSeconds: ttl }).parse(body)
      row = (
        await db.query<Account>(
          `UPDATE cp_accounts SET token_hash=$3,expires_at=clock_timestamp()+$4*interval '1 second',
        revision=revision+1 WHERE project_id=$1 AND id=$2 RETURNING ${accountFields}`,
          [project, accountId, hash(found(token)), input.ttlSeconds],
        )
      ).rows[0]
    } else {
      empty.parse(body)
      row = (
        await db.query<Account>(
          `UPDATE cp_accounts SET token_hash=NULL,revoked_at=clock_timestamp(),
        revision=revision+1 WHERE project_id=$1 AND id=$2 RETURNING ${accountFields}`,
          [project, accountId],
        )
      ).rows[0]
    }
  }
  await changed(db, project)
  return {
    resourceId: accountId,
    value: found(row),
    status: action === "issue" ? 201 : 200,
    ...(token ? { token } : {}),
  }
}
