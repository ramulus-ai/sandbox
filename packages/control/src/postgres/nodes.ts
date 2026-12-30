// SPDX-License-Identifier: AGPL-3.0-only

import {
  type Inventory,
  type NodeProfile,
  type Offer,
  requireState,
  SchedulerError,
  type StartGrant,
} from "../domain/model.ts"
import { eligible, leaseSeconds } from "../domain/policy.ts"
import { fingerprint, type NodePeer } from "../mtls.ts"
import { id, inventorySchema, nodeSchema, parse } from "../validation.ts"
import { type Database, unique } from "./database.ts"
import { checkPlacement, online } from "./placement.ts"
import { nodes } from "./read.ts"
import {
  type Attempt,
  changed,
  event,
  lockProject,
  type NodeRow,
  nodeActivity,
  nodeChanged,
  type Project,
  type Run,
} from "./records.ts"

// Pool IDs are immutable. Serialize pool writers while allowing KEY SHARE
// from a project's foreign-key recheck during settlement. FOR UPDATE here
// can deadlock with a cancellation that already holds the project row.
export async function lockPool(db: Database, pool: string) {
  return db.one<{ frozen: boolean }>("SELECT frozen FROM sc_pools WHERE pool_id=$1 FOR NO KEY UPDATE", [
    pool,
  ])
}
export async function provisionNode(db: Database, profile: NodeProfile) {
  const n = parse(nodeSchema, profile)
  await lockPool(db, n.poolId)
  await db.one(
    `INSERT INTO sc_nodes(node_id,pool_id,fingerprint,profile)
 VALUES($1,$2,$3,$4) ON CONFLICT(node_id) DO UPDATE SET profile=excluded.profile
 WHERE sc_nodes.pool_id=excluded.pool_id AND NOT EXISTS(SELECT FROM sc_runs WHERE node_id=$1 AND NOT cleanup)
 AND sc_nodes.fingerprint=excluded.fingerprint RETURNING node_id`,
    [n.nodeId, n.poolId, n.fingerprint, n],
    409,
    "node_conflict",
  )
  await nodeChanged(db, n.nodeId)
}

// Pool operations use one lock order: pool, project, run, stream. Distinct
// pools and HTTP submissions can proceed independently.
export async function lockNode(db: Database, peer: NodePeer) {
  const pin = fingerprint(peer)
  await db.one(
    `SELECT FROM sc_pools WHERE pool_id=(SELECT pool_id FROM sc_nodes WHERE fingerprint=$1)
 FOR NO KEY UPDATE`,
    [pin],
    403,
    "node_unknown",
  )
  return db.one<NodeRow>(
    "SELECT * FROM sc_nodes WHERE fingerprint=$1 FOR UPDATE",
    [pin],
    403,
    "node_unknown",
  )
}
export async function heartbeat(db: Database, peer: NodePeer, inventory: Inventory) {
  const n = await lockNode(db, peer)
  const info = parse(inventorySchema, inventory)
  const expected = await db.rows<Attempt>(
    `SELECT * FROM sc_attempts WHERE node_id=$1 AND closed_at IS NULL
 AND intent_at IS NOT NULL`,
    [n.node_id],
  )
  const live = new Map(info.attempts.map((a) => [a.attemptId, a.volumeGeneration ?? null]))
  const match =
    live.size === expected.length &&
    live.size === info.attempts.length &&
    expected.every((a) => live.get(a.attempt_id) === a.generation)
  const expired = n.seen_at && !online(n, await db.now())
  const rebooted = n.inventory && info.bootId !== n.inventory.bootId
  const state =
    !match || expired || rebooted || !info.defaultDeny || !info.hardQuota
      ? "quarantined"
      : n.state === "offline"
        ? "ready"
        : n.state
  await db.client.query(
    "UPDATE sc_nodes SET state=$2,inventory=$3,seen_at=clock_timestamp() WHERE node_id=$1",
    [n.node_id, state, info],
  )
  if (n.state !== state) {
    await db.history("heartbeat", n.node_id, state)
    await nodeChanged(db, n.node_id)
  }
  return state
}
export async function drain(db: Database, projectId: string, nodeId: string, revision?: string) {
  const { pool_id } = await db.one<Project>("SELECT pool_id FROM sc_projects WHERE project_id=$1", [
    projectId,
  ])
  await lockPool(db, pool_id)
  await db.one(
    `SELECT FROM sc_pools WHERE pool_id=$1 AND isolation='dedicated'
 AND (SELECT count(*) FROM sc_projects WHERE pool_id=$1)=1`,
    [pool_id],
    403,
    "shared_pool",
  )
  const n = await db.one<NodeRow>("SELECT * FROM sc_nodes WHERE node_id=$1 AND pool_id=$2", [
    nodeId,
    pool_id,
  ])
  if (revision !== undefined) {
    const current = await db.one<{ value: string }>(
      `SELECT n.revision+coalesce(a.changes,0) AS value FROM sc_nodes n
    LEFT JOIN sc_node_activity a ON a.node_id=n.node_id AND a.project_id=$2 WHERE n.node_id=$1`,
      [nodeId, projectId],
    )
    requireState(current.value === revision, 412, "revision_mismatch")
  }
  requireState(n.state !== "quarantined", 409, "node_quarantined")
  if (n.state !== "draining") {
    await db.client.query("UPDATE sc_nodes SET state='draining' WHERE node_id=$1", [nodeId])
    await nodeChanged(db, nodeId)
  }
  const result = (await nodes(db, projectId)).find((node) => node.nodeId === nodeId)
  requireState(result, 404, "not_found")
  return result
}

// Pool operators can drain shared capacity. A project administrator must
// instead use drain(), which verifies exclusive ownership.
export async function drainPoolNode(db: Database, poolId: string, nodeId: string, evidence: string) {
  await lockPool(db, poolId)
  const n = await db.one<NodeRow>("SELECT * FROM sc_nodes WHERE node_id=$1 AND pool_id=$2", [
    nodeId,
    poolId,
  ])
  requireState(n.state !== "quarantined", 409, "node_quarantined")
  await db.history("drain", nodeId, parse(id, evidence))
  if (n.state !== "draining") {
    await db.client.query("UPDATE sc_nodes SET state='draining' WHERE node_id=$1", [nodeId])
    await nodeChanged(db, nodeId)
  }
  return db.rows<{ projectId: string; runId: string; attemptId: string }>(
    `SELECT project_id AS "projectId",
    run_id AS "runId",attempt_id AS "attemptId" FROM sc_runs WHERE node_id=$1 AND NOT cleanup ORDER BY run_id`,
    [nodeId],
  )
}

export async function rejoin(db: Database, nodeId: string, evidence: string) {
  const { pool_id } = await db.one<NodeRow>("SELECT pool_id FROM sc_nodes WHERE node_id=$1", [nodeId])
  await lockPool(db, pool_id)
  const n = await db.one<NodeRow>("SELECT * FROM sc_nodes WHERE node_id=$1", [nodeId])
  const open = await db.rows("SELECT FROM sc_runs WHERE node_id=$1 AND NOT cleanup", [nodeId])
  requireState(
    online(n, await db.now()) &&
      !open.length &&
      n.inventory?.attempts.length === 0 &&
      n.inventory.hardQuota &&
      n.inventory.defaultDeny,
    409,
    "reconciliation_required",
  )
  await db.history("rejoin", nodeId, parse(id, evidence))
  await db.client.query("UPDATE sc_nodes SET state='ready' WHERE node_id=$1", [nodeId])
  await nodeChanged(db, nodeId)
}

function offer(p: Project, r: Run, a: Attempt, head?: string | null): Offer {
  return {
    runId: r.run_id,
    projectId: r.project_id,
    attemptId: a.attempt_id,
    nodeId: a.node_id,
    leaseUntil: a.lease_until.toISOString(),
    imageDigest: r.image,
    isolation: p.policy.isolation ?? "dedicated",
    cpus: r.cpus,
    memoryMB: r.memory_mb,
    timeoutSeconds: r.timeout_seconds,
    ...(r.volume_id && a.generation && { volumeId: r.volume_id, volumeGeneration: a.generation }),
    ...(head && { head }),
  }
}

export async function claim(db: Database, peer: NodePeer): Promise<Offer | null> {
  const n = await lockNode(db, peer)
  if (n.state !== "ready" || !online(n, await db.now()) || !n.inventory) return null
  const used = await db.one<{ slots: number; cpu: string; memory: string }>(
    `SELECT count(*)::int AS slots,
 coalesce(sum(cpus),0) AS cpu,coalesce(sum(memory_mb),0) AS memory FROM sc_runs WHERE node_id=$1 AND NOT cleanup`,
    [n.node_id],
  )
  if (used.slots >= n.profile.capacity) return null
  const candidates = await db.rows<{ project_id: string }>(
    `SELECT project_id FROM sc_projects p
 WHERE pool_id=$1 AND EXISTS (SELECT FROM sc_runs r WHERE r.project_id=p.project_id AND state='queued')
 ORDER BY last_served,project_id`,
    [n.pool_id],
  )
  for (const candidate of candidates) {
    const p = await lockProject(db, candidate.project_id)
    const [r] = await db.rows<Run>(
      `SELECT r.* FROM sc_runs r LEFT JOIN sc_volumes v USING(project_id,volume_id)
   WHERE r.project_id=$1 AND r.state='queued' AND r.deadline>clock_timestamp()
   AND (r.volume_id IS NULL OR ($6 AND v.location=$2)) AND r.cpus<=$3 AND r.memory_mb<=$4
   AND (SELECT count(*) FROM sc_runs WHERE project_id=$1 AND NOT cleanup AND state<>'queued')<$5
   ORDER BY r.created_at,r.run_id LIMIT 1 FOR UPDATE OF r`,
      [
        p.project_id,
        n.profile.location,
        n.profile.cpus - Number(used.cpu),
        n.profile.memoryMB - Number(used.memory),
        p.policy.maxConcurrent,
        n.inventory.storage === true && !p.paused.includes("storage"),
      ],
    )
    if (!r) continue
    try {
      checkPlacement(p, n, r, await db.now())
    } catch (e) {
      if (!(e instanceof SchedulerError)) throw e
      if (r.reason !== e.code && e.code !== "node_ineligible") {
        const next = await db.one<Run>(
          "UPDATE sc_runs SET reason=$2,revision=revision+1 WHERE run_id=$1 RETURNING *",
          [r.run_id, e.code],
        )
        await changed(db, next)
      }
      continue
    }
    const volume = r.volume_id
      ? await db.one<{ generation: string; revision: string; head: string | null }>(
          `UPDATE sc_volumes
   SET generation=generation+1,revision=revision+1 WHERE project_id=$1 AND volume_id=$2 RETURNING *`,
          [p.project_id, r.volume_id],
        )
      : null
    if (volume && r.volume_id) await event(db, p.project_id, "volume", r.volume_id, volume.revision)
    const a = await db.one<Attempt>(
      `INSERT INTO sc_attempts(attempt_id,run_id,node_id,generation,lease_until)
   VALUES($1,$2,$3,$4,least($5::timestamptz,clock_timestamp()+$6*interval '1 second')) RETURNING *`,
      [unique("attempt"), r.run_id, n.node_id, volume?.generation, r.deadline, leaseSeconds],
    )
    const assigned = await db.one<Run>(
      `UPDATE sc_runs SET state='assigned',attempt_id=$2,node_id=$3,revision=revision+1,reason=NULL
   WHERE run_id=$1 RETURNING *`,
      [r.run_id, a.attempt_id, n.node_id],
    )
    await db.client.query("UPDATE sc_projects SET last_served=nextval('sc_turn') WHERE project_id=$1", [
      p.project_id,
    ])
    await changed(db, assigned)
    await nodeActivity(db, r.project_id, n.node_id)
    return offer(p, assigned, a, volume?.head)
  }
  return null
}

export async function attempt(db: Database, attemptId: string, nodeId?: string) {
  const { project_id, pool_id } = await db.one<{ project_id: string; pool_id: string }>(
    `SELECT project_id,pool_id FROM sc_attempts a
 JOIN sc_runs r USING(run_id) JOIN sc_projects USING(project_id) WHERE a.attempt_id=$1 AND ($2::text IS NULL OR a.node_id=$2)`,
    [parse(id, attemptId), nodeId],
  )
  await lockPool(db, pool_id)
  const p = await lockProject(db, project_id)
  const a = await db.one<Attempt>("SELECT * FROM sc_attempts WHERE attempt_id=$1 FOR UPDATE", [
    attemptId,
  ])
  const r = await db.one<Run>("SELECT * FROM sc_runs WHERE run_id=$1 FOR UPDATE", [a.run_id])
  return { a, r, p, now: await db.now() }
}
export type Context = Awaited<ReturnType<typeof attempt>>
export function valid({ a, r, now }: Context) {
  return (
    !a.closed_at &&
    a.attempt_id === r.attempt_id &&
    a.lease_until > now &&
    !r.cleanup &&
    r.state !== "recovery"
  )
}

// An offer never includes the command. This one-shot handoff is durable before
// the caller may send anything to the node. Losing its reply requires recovery.
export async function authorizeStart(
  db: Database,
  peer: NodePeer,
  attemptId: string,
): Promise<StartGrant> {
  const n = await lockNode(db, peer)
  const ctx = await attempt(db, attemptId, n.node_id)
  const { a, r, p, now } = ctx
  requireState(
    valid(ctx) && !a.intent_at && !a.fence_receipt && !a.destruction_receipt && r.state === "assigned",
    409,
    "invalid_lease",
  )
  checkPlacement(p, n, r, now)
  const { command } = await db.one<{ command: string[] }>(
    "SELECT command FROM sc_runs WHERE run_id=$1 AND command IS NOT NULL",
    [r.run_id],
  )
  const volume = r.volume_id
    ? await db.one<{ head: string | null }>(
        "SELECT head FROM sc_volumes WHERE project_id=$1 AND volume_id=$2 AND generation=$3",
        [r.project_id, r.volume_id, a.generation],
        409,
        "fenced",
      )
    : null
  const issued = await db.one<Attempt>(
    `UPDATE sc_attempts SET intent_at=$2,stop_at=$2::timestamptz+$3::int*interval '1 second',
 lease_until=$2::timestamptz+least($3::int,$4::int)*interval '1 second' WHERE attempt_id=$1 AND intent_at IS NULL
 AND lease_until>clock_timestamp() RETURNING *`,
    [attemptId, now, r.timeout_seconds, leaseSeconds],
    409,
    "invalid_lease",
  )
  requireState(issued.stop_at, 409, "invalid_lease")
  await db.client.query("UPDATE sc_runs SET command=NULL WHERE run_id=$1", [r.run_id])
  await db.history("start_intent", r.run_id, attemptId, n.node_id)
  return {
    ...offer(p, r, issued, volume?.head),
    command,
    network: "none",
    stopAt: issued.stop_at.toISOString(),
  }
}

export async function orders(db: Database, peer: NodePeer) {
  const n = await lockNode(db, peer)
  const now = await db.now()
  const rows = await db.rows<{
    policy: Project["policy"]
    approval: Project["approval"]
    stopAt: Date | null
    timeoutSeconds: number
    attemptId: string
    runId: string
    leaseUntil: Date
    action: "offer" | "stop" | "observe"
  }>(
    `SELECT a.attempt_id AS "attemptId",r.run_id AS "runId",a.lease_until AS "leaseUntil",
 p.policy,p.approval,a.stop_at AS "stopAt",r.timeout_seconds AS "timeoutSeconds",
 CASE WHEN r.state IN ('canceling','recovery') OR a.lease_until<=clock_timestamp() OR $2 OR a.fence_receipt IS NOT NULL OR a.destruction_receipt IS NOT NULL
 OR 'isolation'=ANY(p.paused) OR (r.volume_id IS NOT NULL AND ('storage'=ANY(p.paused) OR NOT $3))
 OR (a.intent_at IS NOT NULL AND a.stop_at IS NULL)
 THEN 'stop'
 WHEN a.intent_at IS NULL THEN 'offer' ELSE 'observe' END AS action
 FROM sc_attempts a JOIN sc_runs r USING(run_id) JOIN sc_projects p USING(project_id)
 WHERE a.node_id=$1 AND a.closed_at IS NULL ORDER BY a.assigned_at`,
    [n.node_id, n.state === "quarantined" || !online(n, now), n.inventory?.storage === true],
  )
  return rows.map(
    ({ attemptId, runId, leaseUntil, action, policy, approval, stopAt, timeoutSeconds }) => {
      // Check the original deadline after handoff. A fresh timeout on every
      // poll would incorrectly stop a run with a still-valid review.
      const until = stopAt ? +stopAt : +now + 1000 * timeoutSeconds
      if (!n.inventory || !eligible(policy, n.profile, n.inventory, approval, until)) action = "stop"
      return { attemptId, runId, leaseUntil, action }
    },
  )
}
