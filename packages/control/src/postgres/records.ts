// SPDX-License-Identifier: AGPL-3.0-only

import type {
  Change,
  Gate,
  Inventory,
  NodeProfile,
  NodeView,
  ProjectPolicy,
  Rates,
  RunView,
  SharedApproval,
} from "../domain/model.ts"
import { requireState } from "../domain/model.ts"
import type { Database } from "./database.ts"

export interface Project {
  project_id: string
  pool_id: string
  policy: ProjectPolicy
  approval: SharedApproval | null
  paused: Gate[]
  spent: string
  reserved: string
  revision: string
  frozen: boolean
}
export interface Run {
  run_id: string
  project_id: string
  operation_id: string
  credential_id: string
  volume_id: string | null
  cpus: number
  memory_mb: number
  timeout_seconds: number
  image: string
  rates: Rates
  reserve: string
  state: RunView["state"]
  reason: string | null
  revision: string
  cleanup: boolean
  created_at: Date
  deadline: Date
  node_id: string | null
  attempt_id: string | null
  job_id: string | null
  started_at: Date | null
  finished_at: Date | null
  canceled_at: Date | null
}
export interface Attempt {
  attempt_id: string
  run_id: string
  node_id: string
  generation: string | null
  lease_until: Date
  intent_at: Date | null
  stop_at: Date | null
  fence_receipt: string | null
  destruction_receipt: string | null
  closed_at: Date | null
}
export interface NodeRow {
  node_id: string
  pool_id: string
  profile: NodeProfile
  inventory: Inventory | null
  state: NodeView["state"]
  seen_at: Date | null
  revision: string
}

export type Summary = Omit<
  Run,
  "rates" | "reserve" | "image" | "attempt_id" | "canceled_at" | "credential_id"
>
export function view(r: Summary): RunView {
  return {
    projectId: r.project_id,
    runId: r.run_id,
    operationId: r.operation_id,
    state: r.state,
    revision: r.revision,
    cleanup: r.cleanup,
    createdAt: r.created_at.toISOString(),
    deadline: r.deadline.toISOString(),
    ...(r.reason && { reason: r.reason }),
    ...(r.volume_id && { volumeId: r.volume_id }),
    ...(r.node_id && { nodeId: r.node_id }),
    ...(r.job_id && {
      jobId: r.job_id,
      cpus: r.cpus,
      memoryMB: r.memory_mb,
      timeoutSeconds: r.timeout_seconds,
    }),
    ...(r.started_at && { startedAt: r.started_at.toISOString() }),
    ...(r.finished_at && { finishedAt: r.finished_at.toISOString() }),
  }
}
export async function lockProject(db: Database, projectId: string) {
  // Read the freeze bit after acquiring the project lock. A concurrent
  // restore may have committed while this statement waited for the row.
  const project = await db.one<Project>(
    `SELECT * FROM sc_projects WHERE project_id=$1 FOR UPDATE`,
    [projectId],
    503,
    "scheduler_unavailable",
  )
  const { frozen } = await db.one<{ frozen: boolean }>("SELECT frozen FROM sc_pools WHERE pool_id=$1", [
    project.pool_id,
  ])
  return { ...project, frozen }
}

export async function event(
  db: Database,
  projectId: string,
  entity: Change["entity"],
  resourceId: string,
  revision: string,
) {
  const result = await db.client.query(
    `WITH published AS (
  UPDATE sc_streams SET seq=seq+1 WHERE project_id=$1 RETURNING seq
 ) INSERT INTO sc_events(project_id,seq,entity,resource_id,revision)
 SELECT $1,seq,$2,$3,$4 FROM published`,
    [projectId, entity, resourceId, revision],
  )
  requireState(result.rowCount === 1, 503, "missing_stream")
}
export async function changed(db: Database, run: Run) {
  await event(db, run.project_id, "run", run.run_id, run.revision)
  return view(run)
}

export async function nodeChanged(db: Database, nodeId: string) {
  const node = await db.one<NodeRow>(
    "UPDATE sc_nodes SET revision=revision+1 WHERE node_id=$1 RETURNING *",
    [nodeId],
  )
  const projects = await db.rows<{ project_id: string; revision: string }>(
    `SELECT p.project_id,$2::bigint+coalesce(a.changes,0) AS revision FROM sc_projects p
    LEFT JOIN sc_node_activity a ON p.project_id=a.project_id AND a.node_id=$3
    WHERE p.pool_id=$1 ORDER BY p.project_id`,
    [node.pool_id, node.revision, nodeId],
  )
  for (const p of projects) await event(db, p.project_id, "node", nodeId, p.revision)
}

// A node's health concerns the whole pool. Its workload activity is visible
// only to the owning project, including revision numbers and cursors.
export async function nodeActivity(db: Database, projectId: string, nodeId: string) {
  const { revision } = await db.one<{ revision: string }>(
    `INSERT INTO sc_node_activity(project_id,node_id,changes)
 VALUES($1,$2,1) ON CONFLICT(project_id,node_id) DO UPDATE SET changes=sc_node_activity.changes+1
 RETURNING changes+(SELECT revision FROM sc_nodes WHERE node_id=$2) AS revision`,
    [projectId, nodeId],
  )
  await event(db, projectId, "node", nodeId, revision)
}

export async function balance(db: Database, projectId: string, reserved: number, spent: number) {
  const { revision } = await db.one<{ revision: string }>(
    `UPDATE sc_projects
 SET reserved=reserved+$2, spent=spent+$3, revision=revision+1
 WHERE project_id=$1 AND reserved+$2 BETWEEN 0 AND 9007199254740991
 AND spent+$3 BETWEEN 0 AND 9007199254740991 RETURNING revision`,
    [projectId, reserved, spent],
    409,
    "accounting_overflow",
  )
  await event(db, projectId, "usage", projectId, revision)
}
