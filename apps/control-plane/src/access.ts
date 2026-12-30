// SPDX-License-Identifier: AGPL-3.0-only
import type { PoolClient } from "pg"
import { z } from "zod"
import { found, hash, id, type Page, Problem, page, requireAccess, sameSecret } from "./common.ts"

export const roles = z.enum([
  "viewer",
  "developer",
  "data-admin",
  "project-admin",
  "operator",
  "auditor",
])
type Role = z.infer<typeof roles>
export const machinePermissions = z.enum([
  "runs:read",
  "runs:submit",
  "runs:cancel",
  "events:read",
  "usage:read",
])
type MachinePermission = z.infer<typeof machinePermissions>
export type Permission =
  | MachinePermission
  | "members:manage"
  | "accounts:manage"
  | "policies:manage"
  | "audit:read"
  | "audit:export"
  | "nodes:read"
  | "nodes:manage"
  | "volumes:read"
  | "files:read"
  | "backups:export"

const grants: Record<Role, readonly Permission[]> = {
  viewer: ["runs:read", "events:read", "volumes:read"],
  developer: ["runs:read", "runs:submit", "runs:cancel", "events:read", "volumes:read", "files:read"],
  "data-admin": ["volumes:read", "backups:export"],
  "project-admin": [
    "members:manage",
    "accounts:manage",
    "policies:manage",
    "usage:read",
    "runs:read",
    "events:read",
    "volumes:read",
  ],
  operator: ["nodes:read", "nodes:manage", "usage:read", "runs:read", "events:read"],
  auditor: ["audit:read", "audit:export"],
}

export const sessionCookie = "__Host-sandbox-session"
export const challengeCookie = "__Host-sandbox-challenge"
export function cookie(request: Request, name: string) {
  const values =
    request.headers
      .get("cookie")
      ?.split(";")
      .map((c) => c.trim())
      .filter((c) => c.startsWith(`${name}=`)) ?? []
  if (values.length > 1) throw new Problem(400, "ambiguous_identity")
  return values[0]?.slice(name.length + 1)
}

interface User {
  kind: "user"
  issuer: string
  subject: string
  credentialId: string
  actorId: string
  groups: string[]
  recent: boolean
  expiresAt: Date
  serverTime?: Date
  csrf: string
}

interface Service {
  kind: "service"
  credentialId: string
  actorId: string
  projectId: string
  permissions: MachinePermission[]
  volumeIds: string[]
  expiresAt: Date
}
export type Actor = User | Service

export async function authenticate(
  db: PoolClient,
  request: Request,
  origin: string,
  write = false,
): Promise<Actor> {
  const session = cookie(request, sessionCookie)
  const header = request.headers.get("authorization")
  if (session !== undefined && header !== null) throw new Problem(400, "ambiguous_identity")
  if (header !== null) {
    const token = /^Bearer ([a-f0-9]{64})$/.exec(header)?.[1]
    if (!token) throw new Problem(401, "unauthorized")
    const { rows } = await db.query<{
      id: string
      projectId: string
      permissions: string[]
      volumeIds: string[]
      expiresAt: Date
      revision: string
    }>(
      `SELECT id,project_id AS "projectId",permissions,volume_ids AS "volumeIds",expires_at AS "expiresAt",revision
        FROM cp_accounts WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
        ${write ? "FOR SHARE" : ""}`,
      [hash(token)],
    )
    const row = rows[0]
    if (!row) throw new Problem(401, "unauthorized")
    return {
      kind: "service",
      actorId: row.id,
      credentialId: `${row.id}.${row.revision}`,
      projectId: row.projectId,
      permissions: z.array(machinePermissions).parse(row.permissions),
      volumeIds: row.volumeIds,
      expiresAt: row.expiresAt,
    }
  }
  if (!session || !/^[a-f0-9]{64}$/.test(session)) throw new Problem(401, "unauthorized")
  const csrf = hash(`csrf/${session}`)
  if (write)
    requireAccess(
      request.headers.get("origin") === origin && sameSecret(request.headers.get("x-csrf-token"), csrf),
    )
  const { rows } = await db.query<Omit<User, "kind" | "csrf" | "actorId">>(
    `SELECT s.credential_id AS "credentialId",s.issuer,s.subject,
     clock_timestamp() AS "serverTime",s.groups,s.authenticated_at > clock_timestamp() - interval '5 minutes' AS recent,s.expires_at AS "expiresAt"
     FROM cp_sessions s JOIN cp_directory d USING(issuer,subject)
     WHERE s.token_hash=$1 AND d.enabled AND s.expires_at>clock_timestamp() ${write ? "FOR SHARE" : ""}`,
    [hash(session)],
  )
  const row = rows[0]
  if (!row) throw new Problem(401, "unauthorized")
  // Another tab can replace the same-origin cookie between two reads. This
  // optional precondition only narrows an authenticated browser session.
  const expected = request.headers.get("x-sandbox-session-id")
  if (expected !== null && expected !== row.credentialId) throw new Problem(401, "session_changed")
  return { ...row, kind: "user", csrf, actorId: hash(JSON.stringify([row.issuer, row.subject])) }
}

export function recent(actor: Actor): asserts actor is User {
  requireAccess(actor.kind === "user")
  if (!actor.recent) throw new Problem(403, "reauthentication_required")
}

interface Project {
  projectId: string
  organizationId: string
  name: string
  revision: string
  version: string
}
export interface Scope extends Project {
  actor: Actor
  roles: Role[]
  permissions: Permission[]
  volumeIds: string[]
  backupIds: string[]
  authzVersion: string
}
interface Binding {
  role: Role
  volumeIds: string[]
}

function scope(actor: Actor, project: Project, bindings: Binding[]): Scope {
  const assigned = [...new Set(bindings.map((b) => roles.parse(b.role)))].sort()
  const permissions: Permission[] =
    actor.kind === "service"
      ? actor.permissions
      : [...new Set(assigned.flatMap((role) => grants[role]))].sort()
  const volumeIds =
    actor.kind === "service"
      ? actor.volumeIds
      : bindings.filter((b) => b.role === "developer").flatMap((b) => b.volumeIds)
  const backupIds = bindings.filter((b) => b.role === "data-admin").flatMap((b) => b.volumeIds)
  const authzVersion = hash(
    JSON.stringify([
      project.projectId,
      actor.credentialId,
      project.version,
      permissions,
      volumeIds,
      backupIds,
    ]),
  )
  return { ...project, actor, roles: assigned, permissions, volumeIds, backupIds, authzVersion }
}

function describe(s: Scope) {
  const {
    projectId,
    organizationId,
    name,
    revision,
    authzVersion,
    roles,
    permissions,
    volumeIds,
    backupIds,
  } = s
  return {
    projectId,
    organizationId,
    name,
    revision,
    authzVersion,
    roles,
    permissions,
    volumeIds,
    backupIds,
  }
}

const projectFields = `p.project_id AS "projectId",p.organization_id AS "organizationId",p.name,p.revision,p.authz_version AS version`
const matched = `m.project_id=p.project_id AND o.issuer=$1 AND
  ((m.kind='user' AND m.subject=$2) OR (m.kind='group' AND m.subject=ANY($3::text[])))`

export async function listProjects(db: PoolClient, actor: Actor, { cursor, limit }: Page) {
  if (actor.kind === "service") {
    const project = await authorize(db, actor, actor.projectId)
    return { items: cursor && cursor >= actor.projectId ? [] : [describe(project)] }
  }
  const { rows } = await db.query<Project & { bindings: Binding[] }>(
    `SELECT ${projectFields},
      jsonb_agg(jsonb_build_object('role',m.role,'volumeIds',m.volume_ids) ORDER BY m.id) AS bindings
    FROM cp_projects p JOIN cp_organizations o USING(organization_id) JOIN cp_members m ON ${matched}
    WHERE p.project_id>$4 GROUP BY p.project_id ORDER BY p.project_id LIMIT $5`,
    [actor.issuer, actor.subject, actor.groups, cursor ?? "", limit + 1],
  )
  return page(
    rows.map((p) => describe(scope(actor, p, p.bindings))),
    limit,
    (p) => p.projectId,
  )
}

export async function authorize(
  db: PoolClient,
  actor: Actor,
  projectId: string,
  write = false,
): Promise<Scope> {
  if (actor.kind === "service" && actor.projectId !== projectId) throw new Problem(404, "not_found")
  const result = await db.query<Project>(
    `SELECT ${projectFields} FROM cp_projects p WHERE p.project_id=$1 ${write ? "FOR UPDATE" : ""}`,
    [projectId],
  )
  const project = found(result.rows[0])
  if (actor.kind === "service") return scope(actor, project, [])
  // Re-read bindings AFTER acquiring the project lock, including after a concurrent revocation.
  const { rows } = await db.query<Binding>(
    `SELECT m.role,m.volume_ids AS "volumeIds"
    FROM cp_projects p JOIN cp_organizations o USING(organization_id) JOIN cp_members m ON ${matched}
    WHERE p.project_id=$4 ORDER BY m.id`,
    [actor.issuer, actor.subject, actor.groups, projectId],
  )
  if (!rows.length) throw new Problem(404, "not_found")
  return scope(actor, project, rows)
}

export function check(scope: Scope, permission: Permission) {
  requireAccess(scope.permissions.includes(permission))
}

export function projectContext(request: Request, actor: Actor, pathProject?: string) {
  const header = request.headers.get("x-sandbox-project")
  if (pathProject && header !== null && header !== pathProject)
    throw new Problem(400, "project_mismatch")
  const project = pathProject ?? header ?? (actor.kind === "service" ? actor.projectId : null)
  if (!project) throw new Problem(400, "project_required")
  return id.parse(project)
}

export function seesAllRuns(s: Scope) {
  return s.roles.some((r) => r === "viewer" || r === "operator" || r === "project-admin")
}

export function canUseVolume(s: Scope, volumeId: string | undefined) {
  return volumeId === undefined || s.volumeIds.includes(volumeId)
}
