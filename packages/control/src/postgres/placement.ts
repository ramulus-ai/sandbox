// SPDX-License-Identifier: AGPL-3.0-only

import { type Inventory, requireState, SchedulerError } from "../domain/model.ts"
import { admission, eligible, heartbeatSeconds } from "../domain/policy.ts"
import type { Database } from "./database.ts"
import type { NodeRow, Project, Run } from "./records.ts"

type Demand = Pick<Run, "cpus" | "memory_mb" | "timeout_seconds" | "volume_id">
type Candidate = Pick<NodeRow, "profile" | "pool_id" | "seen_at" | "state"> & {
  inventory: Omit<Inventory, "attempts"> | null
}

export function online(n: Candidate, now: Date) {
  return !!n.seen_at && +now - +n.seen_at < heartbeatSeconds * 1000
}

export function verifyProject(p: Project, volume: boolean, now: Date) {
  requireState(!p.frozen, 503, "pool_frozen")
  requireState(!volume || !p.paused.includes("storage"), 503, "storage_paused")
  admission(p.policy, p.paused, p.approval, +now)
}

function verifyBudget(p: Project) {
  requireState(Number(p.spent) + Number(p.reserved) <= p.policy.hardLimitMicros, 429, "budget_exceeded")
}

function compatible(p: Project, n: Candidate, r: Demand, now: Date) {
  const until = +now + 1000 * r.timeout_seconds
  return (
    n.inventory &&
    n.profile.cpus >= r.cpus &&
    n.profile.memoryMB >= r.memory_mb &&
    (!r.volume_id || n.inventory.storage === true) &&
    eligible(p.policy, n.profile, n.inventory, p.approval, until)
  )
}

export function checkPlacement(p: Project, n: NodeRow, r: Run, now: Date) {
  verifyProject(p, !!r.volume_id, now)
  requireState(n.state === "ready" && online(n, now) && compatible(p, n, r, now), 409, "node_ineligible")
  verifyBudget(p)
}

// An idle match awaiting a pull and a busy match both wait for capacity.
// Only claim needs live node utilization. Never infer a pool reason from a
// single claimant or expose another project's activity in the run view.
export function queuedReason(
  p: Project,
  r: Demand & { location: string | null },
  active: number,
  nodes: readonly Candidate[],
  now: Date,
) {
  try {
    verifyProject(p, !!r.volume_id, now)
    verifyBudget(p)
  } catch (error) {
    if (error instanceof SchedulerError) return error.code
    throw error
  }
  if (active >= p.policy.maxConcurrent) return "project_concurrency"
  let available = false
  for (const n of nodes) {
    if (n.pool_id !== p.pool_id || n.state !== "ready" || !online(n, now) || !n.inventory) continue
    available = true
    if (r.volume_id && n.profile.location !== r.location) continue
    if (compatible(p, n, r, now)) return "waiting_for_capacity"
  }
  return available ? "no_compatible_nodes" : "no_available_nodes"
}

// Read each pool once per page. The attempt journal can be much larger than
// the capabilities and is irrelevant to compatibility.
export async function placementNodes(db: Database, pools: string[]) {
  return db.rows<Candidate>(
    `SELECT pool_id,state,seen_at,profile,inventory - 'attempts' AS inventory
    FROM sc_nodes WHERE pool_id=ANY($1::text[]) AND state='ready' AND inventory IS NOT NULL
    AND seen_at>statement_timestamp()-$2*interval '1 second'`,
    [pools, heartbeatSeconds],
  )
}

interface PageKey {
  run_id: string
  deadline: string
  project_id: string
  pool_id: string
}
interface Pass {
  cutoff: string
  ceiling: string
  after: PageKey
}

// A hint only. Keep progress across pooled connections without writing a
// "checked" timestamp to every unchanged run. Restart, rollback or contention
// can delay a refresh until the next pass. Claims never consult the hint.
const passes = new Map<string, Pass>()

async function placementPage(db: Database, limit: number) {
  const [head] = await db.rows<{ scope: string; cutoff: string; ceiling: string }>(
    `SELECT json_build_array(inet_server_addr(),inet_server_port(),current_database(),
      'sc_runs'::regclass::oid)::text AS scope,
      statement_timestamp()::text AS cutoff, deadline::text AS ceiling
    FROM sc_runs WHERE state='queued' AND deadline>statement_timestamp()
    ORDER BY deadline DESC LIMIT 1`,
  )
  if (!head) return []
  // Seek on sc_queue_expiry, retaining native microseconds and breaking ties
  // by run ID. Freeze the cohort so continuous intake cannot extend a pass.
  const seek = (previous?: Pass) => {
    const { cutoff, ceiling } = previous ?? head
    return db.rows<PageKey>(
      `SELECT r.run_id,r.deadline::text AS deadline,r.project_id,p.pool_id
     FROM (SELECT run_id,deadline,project_id FROM sc_runs
       WHERE state='queued' AND deadline>statement_timestamp()
       AND (deadline,run_id)>($1::timestamptz,$2) AND deadline<=$3 AND created_at<=$4
       ORDER BY deadline,run_id LIMIT $5) r
     JOIN sc_projects p USING(project_id) ORDER BY r.deadline,r.run_id`,
      [
        previous?.after.deadline ?? "-infinity",
        previous?.after.run_id ?? "",
        ceiling,
        cutoff,
        limit + 1,
      ],
    )
  }
  let previous = passes.get(head.scope)
  let page = await seek(previous)
  // The tail may have been claimed or canceled since the previous tick.
  if (previous && !page.length) {
    previous = undefined
    page = await seek()
  }
  const { cutoff, ceiling } = previous ?? head
  passes.delete(head.scope)
  const after = page[limit - 1]
  if (after && page.length > limit) {
    // Bound hints even for a worker cycling through disposable schemas.
    if (passes.size >= 64) passes.delete(passes.keys().next().value ?? "")
    passes.set(head.scope, { cutoff, ceiling, after })
    page.pop()
  }
  return page
}

type Queued = Demand & Pick<Run, "run_id" | "project_id" | "reason"> & { location: string | null }

export async function refreshQueued(db: Database, limit: number) {
  const page = await placementPage(db, limit)
  if (!page.length) return 0

  // Recovery may already hold pool locks. Never wait for another pool or
  // project here. Acquire in pool -> project order and take a fresh snapshot
  // after the locks, including any intervening claim, cancel or policy edit.
  const pools = await db.rows<{ pool_id: string }>(
    `SELECT pool_id FROM sc_pools WHERE pool_id=ANY($1::text[])
    ORDER BY pool_id FOR NO KEY UPDATE SKIP LOCKED`,
    [page.map((r) => r.pool_id)],
  )
  if (!pools.length) return 0
  const projects = await db.rows<Project>(
    `SELECT p.*,s.frozen FROM sc_projects p JOIN sc_pools s USING(pool_id)
    WHERE p.pool_id=ANY($1::text[]) AND p.project_id=ANY($2::text[])
    ORDER BY p.project_id FOR UPDATE OF p SKIP LOCKED`,
    [pools.map((p) => p.pool_id), page.map((r) => r.project_id)],
  )
  if (!projects.length) return 0
  const byProject = new Map(projects.map((p) => [p.project_id, p]))
  const queued = await db.rows<Queued & { active: number; now: Date }>(
    `WITH usage AS (
      SELECT project_id,count(*)::int AS active FROM sc_runs
      WHERE project_id=ANY($1::text[]) AND NOT cleanup AND state<>'queued' GROUP BY project_id
    )
    SELECT r.run_id,r.project_id,r.cpus,r.memory_mb,r.timeout_seconds,r.volume_id,r.reason,
      v.location,coalesce(u.active,0) AS active,statement_timestamp() AS now
    FROM sc_runs r LEFT JOIN sc_volumes v USING(project_id,volume_id)
    LEFT JOIN usage u ON u.project_id=r.project_id
    WHERE r.project_id=ANY($1::text[]) AND r.run_id=ANY($2::text[])
    AND r.state='queued' AND r.deadline>statement_timestamp() ORDER BY r.project_id,r.run_id`,
    [Array.from(byProject.keys()), page.map((r) => r.run_id)],
  )
  if (!queued.length) return 0
  const nodes = await placementNodes(db, Array.from(new Set(projects.map((p) => p.pool_id))))
  const byPool = new Map<string, Candidate[]>()
  for (const n of nodes) {
    const group = byPool.get(n.pool_id)
    if (group) group.push(n)
    else byPool.set(n.pool_id, [n])
  }
  const changes = []
  for (const r of queued) {
    const p = byProject.get(r.project_id)
    if (!p) continue
    const reason = queuedReason(p, r, r.active, byPool.get(p.pool_id) ?? [], r.now)
    if (reason !== r.reason) changes.push({ runId: r.run_id, reason })
  }
  if (!changes.length) return 0
  // Reserve a consecutive sequence range per project in the same transaction
  // as the guarded updates. A page of changes costs one write round trip.
  const result = await db.one<{ updated: number; published: number }>(
    `WITH updated AS (
      UPDATE sc_runs r SET reason=c.reason,revision=r.revision+1
      FROM unnest($1::text[],$2::text[]) c(run_id,reason)
      WHERE r.run_id=c.run_id AND r.state='queued' AND r.deadline>clock_timestamp()
      AND r.reason IS DISTINCT FROM c.reason RETURNING r.project_id,r.run_id,r.revision
    ), streams AS (
      UPDATE sc_streams s SET seq=s.seq+c.total
      FROM (SELECT project_id,count(*) AS total FROM updated GROUP BY project_id) c
      WHERE s.project_id=c.project_id RETURNING s.project_id,s.seq
    ), published AS (
      INSERT INTO sc_events(project_id,seq,entity,resource_id,revision)
      SELECT u.project_id,s.seq-row_number() OVER (PARTITION BY u.project_id ORDER BY u.run_id DESC)+1,
        'run',u.run_id,u.revision
      FROM updated u JOIN streams s USING(project_id) RETURNING 1
    )
    SELECT (SELECT count(*)::int FROM updated) AS updated,
      (SELECT count(*)::int FROM published) AS published`,
    [changes.map((c) => c.runId), changes.map((c) => c.reason)],
  )
  requireState(result.published === result.updated, 503, "missing_stream")
  return result.updated
}
