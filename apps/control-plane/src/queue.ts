// SPDX-License-Identifier: AGPL-3.0-only
import type { SchedulerTx } from "@sandbox/control"
import type { PoolClient } from "pg"
import { z } from "zod"
import { canUseVolume, check, type Scope, seesAllRuns } from "./access.ts"
import { found, id, match, type Page, Problem, page, requireAccess } from "./common.ts"

export type Queue = Pick<
  SchedulerTx,
  | "submit"
  | "cancel"
  | "runs"
  | "getRun"
  | "owner"
  | "byOperation"
  | "policy"
  | "configureProject"
  | "nodes"
  | "drain"
  | "usage"
  | "ledgerPage"
  | "ledgerRevision"
  | "costs"
  | "projection"
  | "events"
>
export type QueueFactory = (db: PoolClient) => Queue
export type Run = Awaited<ReturnType<Queue["getRun"]>>
export type Change = Awaited<ReturnType<Queue["events"]>>[number]

const runInput = z.strictObject({
  command: z
    .array(
      z
        .string()
        .max(16384)
        .refine((s) => !s.includes("\0")),
    )
    .min(1)
    .max(256)
    .refine((args) => !!args[0]),
  volumeId: id.optional(),
  cpus: z.number().int().positive().optional(),
  memoryMB: z.number().int().min(32).optional(),
  timeoutSeconds: z.number().int().positive().optional(),
  queueSeconds: z.number().int().positive().optional(),
})
const budget = z.number().int().nonnegative()
const policyChange = z
  .strictObject({
    maxConcurrent: z.number().int().min(1).max(100000).optional(),
    maxQueued: z.number().int().min(1).max(100000).optional(),
    softLimitMicros: budget.optional(),
    hardLimitMicros: budget.optional(),
  })
  .refine((change) => Object.keys(change).length > 0)

function schedulerActor(s: Scope) {
  return { projectId: s.projectId, credentialId: s.actor.credentialId }
}

export async function submit(q: Queue, s: Scope, body: unknown, operationId: string, key: string) {
  const input = runInput.parse(body)
  requireAccess(canUseVolume(s, input.volumeId))
  const run = await q.submit(
    schedulerActor(s),
    key,
    {
      command: input.command,
      ...(input.volumeId ? { volumeId: input.volumeId } : {}),
      ...(input.cpus ? { cpus: input.cpus } : {}),
      ...(input.memoryMB ? { memoryMB: input.memoryMB } : {}),
      ...(input.timeoutSeconds ? { timeoutSeconds: input.timeoutSeconds } : {}),
      ...(input.queueSeconds ? { queueSeconds: input.queueSeconds } : {}),
    },
    operationId,
  )
  return { value: run, status: 202, resourceId: run.runId }
}

// A viewer can see a project summary. A developer can act on assigned volumes
// and on their own ephemeral work. A service account acts only on its own runs.
async function controlsRun(q: Queue, s: Scope, run: Run) {
  if (run.projectId !== s.projectId || !canUseVolume(s, run.volumeId)) return false
  if (run.volumeId && s.actor.kind === "user") return true
  return (await q.owner(s.projectId, run.runId)) === s.actor.credentialId
}

async function visible(q: Queue, s: Scope, run: Run) {
  return run.projectId === s.projectId && (seesAllRuns(s) || (await controlsRun(q, s, run)))
}

function cancelable(s: Scope, run: Run) {
  return (
    s.permissions.includes("runs:cancel") &&
    ["queued", "assigned", "running"].includes(run.state) &&
    canUseVolume(s, run.volumeId)
  )
}

// Scoped pages already contain only controlled runs. For users with both
// project visibility and a developer grant, check ephemeral ownership in one
// query against the admission index. Writes always recheck the live scope.
async function actions(db: PoolClient, s: Scope, items: Run[]) {
  const all = seesAllRuns(s)
  const ephemeral = all ? items.filter((r) => !r.volumeId && cancelable(s, r)).map((r) => r.runId) : []
  const owned = new Set(
    ephemeral.length
      ? (
          await db.query<{ resource_id: string }>(
            "SELECT resource_id FROM cp_receipts WHERE project_id=$1 AND credential_id=$2 AND action='run.submit' AND resource_id=ANY($3::text[])",
            [s.projectId, s.actor.credentialId, ephemeral],
          )
        ).rows.map((r) => r.resource_id)
      : [],
  )
  return items.map((r) => ({
    ...r,
    canCancel: cancelable(s, r) && (!all || !!r.volumeId || owned.has(r.runId)),
  }))
}

// Index scoped admissions before paging. A filtered-out row cannot shorten the
// page or disclose an inaccessible run ID in nextCursor. Queue state is always
// read from the scheduler in the same repeatable-read transaction.
async function scopedRuns(db: PoolClient, q: Queue, s: Scope, { limit, cursor }: Page, recent: Run[]) {
  if (cursor) await getRun(q, s, cursor)
  const { rows } = await db.query<{ runId: string }>(
    `SELECT resource_id AS "runId" FROM cp_receipts
    WHERE project_id=$1 AND action='run.submit' AND (
      (credential_id=$2 AND response->>'volumeId' IS NULL) OR
      ((credential_id=$2 OR $3) AND response->>'volumeId'=ANY($4::text[]))
    ) AND ($5::text IS NULL OR (created_at,resource_id)<(
      SELECT created_at,resource_id FROM cp_receipts WHERE project_id=$1 AND action='run.submit' AND resource_id=$5
    )) ORDER BY created_at DESC,resource_id DESC LIMIT $6`,
    [s.projectId, s.actor.credentialId, s.actor.kind === "user", s.volumeIds, cursor ?? null, limit + 1],
  )
  const byId = new Map(recent.map((run) => [run.runId, run]))
  const runs: Run[] = []
  for (const row of rows) {
    const run = byId.get(row.runId) ?? (await q.getRun(s.projectId, row.runId))
    requireAccess(run.projectId === s.projectId && canUseVolume(s, run.volumeId))
    runs.push(run)
  }
  return page(runs, limit, (run) => run.runId)
}

export async function runsPage(db: PoolClient, q: Queue, s: Scope, pagination: Page) {
  const { limit, cursor } = pagination
  const items = await q.runs(s.projectId, limit, cursor)
  const last = items.at(-1)
  const page = seesAllRuns(s)
    ? {
        items,
        ...(last && items.length === limit && (await q.runs(s.projectId, 1, last.runId)).length
          ? { nextCursor: last.runId }
          : {}),
      }
    : await scopedRuns(db, q, s, pagination, items)
  return { ...page, items: await actions(db, s, page.items) }
}

export async function getRun(q: Queue, s: Scope, runId: string) {
  const run = await q.getRun(s.projectId, id.parse(runId))
  found((await visible(q, s, run)) ? run : undefined)
  return { ...run, canCancel: cancelable(s, run) && (!seesAllRuns(s) || (await controlsRun(q, s, run))) }
}

export async function cancel(
  q: Queue,
  s: Scope,
  runId: string,
  revision: string,
  operationId: string,
  key: string,
) {
  const run = await getRun(q, s, runId)
  requireAccess(await controlsRun(q, s, run))
  match(run.revision, revision)
  const value = await q.cancel(schedulerActor(s), key, runId, revision, operationId)
  return { value, status: 202, resourceId: runId }
}

export async function nodesPage(q: Queue, s: Scope, { cursor, limit }: Page) {
  const list = (await q.nodes(s.projectId))
    .filter((n) => !cursor || n.nodeId > cursor)
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId === b.nodeId ? 0 : 1))
  const last = list[limit - 1]
  return {
    items: list.slice(0, limit),
    ...(list.length > limit && last ? { nextCursor: last.nodeId } : {}),
  }
}

// Use the same pool boundary as drain. The scheduler's node view and the IDs
// share the GET snapshot, including the project activity revision used by If-Match.
export async function nodeImpact(db: PoolClient, q: Queue, s: Scope, nodeId: string) {
  const pool = await db.query<{ dedicated: boolean }>(
    `SELECT pool.isolation='dedicated' AND NOT EXISTS (
      SELECT FROM sc_projects other WHERE other.pool_id=p.pool_id AND other.project_id<>p.project_id
    ) AS dedicated FROM sc_projects p JOIN sc_pools pool USING(pool_id) WHERE p.project_id=$1`,
    [s.projectId],
  )
  if (!found(pool.rows[0]).dedicated) throw new Problem(403, "shared_pool")
  const { state, revision, capacity, active } = found(
    (await q.nodes(s.projectId)).find((node) => node.nodeId === nodeId),
  )
  const { rows } = await db.query<{ run_id: string }>(
    `SELECT run_id FROM sc_runs WHERE project_id=$1 AND node_id=$2 AND NOT cleanup
    ORDER BY run_id COLLATE "C" LIMIT 10000`,
    [s.projectId, nodeId],
  )
  // Never return partial impact, even if the node profile limit is exceeded.
  if (rows.length !== active) throw new Problem(503, "state_unavailable")
  return { nodeId, state, revision, capacity, active, runIds: rows.map((row) => row.run_id) }
}

export async function updatePolicy(db: PoolClient, q: Queue, s: Scope, body: unknown, revision: string) {
  match(s.revision, revision)
  const changes = policyChange.parse(body)
  const policy = await q.policy(s.projectId)
  if (!policy) throw new Problem(409, "provisioning_required")
  requireAccess(policy.organizationId === s.organizationId && policy.projectId === s.projectId)
  const next = {
    ...policy,
    maxConcurrent: changes.maxConcurrent ?? policy.maxConcurrent,
    maxQueued: changes.maxQueued ?? policy.maxQueued,
    softLimitMicros: changes.softLimitMicros ?? policy.softLimitMicros,
    hardLimitMicros: changes.hardLimitMicros ?? policy.hardLimitMicros,
  }
  if (next.softLimitMicros > next.hardLimitMicros) throw new Problem(400, "invalid_budget")
  await q.configureProject(next)
  const { rows } = await db.query<{ revision: string }>(
    "UPDATE cp_projects SET revision=revision+1 WHERE project_id=$1 RETURNING revision",
    [s.projectId],
  )
  return { resourceId: s.projectId, value: { policy: next, revision: found(rows[0]).revision } }
}

export async function projection(db: PoolClient, q: Queue, s: Scope) {
  check(s, "events:read")
  const base = await q.projection(s.projectId, s.authzVersion)
  const last = base.runs.at(-1)
  const page = !s.permissions.includes("runs:read")
    ? { items: [] }
    : seesAllRuns(s)
      ? {
          items: base.runs,
          ...(last && base.runs.length === 100 && (await q.runs(s.projectId, 1, last.runId)).length
            ? { nextCursor: last.runId }
            : {}),
        }
      : await scopedRuns(db, q, s, { limit: 100 }, base.runs)
  return {
    projectId: s.projectId,
    authzVersion: s.authzVersion,
    cursor: base.cursor,
    runs: await actions(db, s, page.items),
    ...(page.nextCursor ? { nextRunCursor: page.nextCursor } : {}),
    nodes: s.permissions.includes("nodes:read") ? base.nodes : [],
    ...(s.permissions.includes("usage:read") ? { usage: base.usage } : {}),
  }
}

export async function visibleEvent(q: Queue, s: Scope, event: Change) {
  switch (event.entity) {
    case "node":
      return s.permissions.includes("nodes:read")
    case "usage":
      return s.permissions.includes("usage:read")
    case "volume":
      return (
        s.permissions.includes("volumes:read") &&
        (s.volumeIds.includes(event.resourceId) ||
          s.backupIds.includes(event.resourceId) ||
          s.roles.some((r) => r === "viewer" || r === "project-admin"))
      )
    case "run":
    case "operation": {
      if (!s.permissions.includes("runs:read")) return false
      if (seesAllRuns(s)) return true
      // A removed object can no longer establish ownership. Require a fresh snapshot.
      if (event.kind === "removed") throw new Problem(410, "projection_expired")
      const run =
        event.entity === "run"
          ? await q.getRun(s.projectId, event.resourceId)
          : await q.byOperation(s.projectId, event.resourceId)
      return visible(q, s, run)
    }
    default:
      return false
  }
}
