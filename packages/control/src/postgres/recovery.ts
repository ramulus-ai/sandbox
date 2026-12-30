// SPDX-License-Identifier: AGPL-3.0-only

import { type Completion, type RunView, requireState } from "../domain/model.ts"
import { eligible, heartbeatSeconds, leaseSeconds } from "../domain/policy.ts"
import type { NodePeer } from "../mtls.ts"
import { completionSchema, digest, id, parse } from "../validation.ts"
import type { Database } from "./database.ts"
import { settle } from "./ledger.ts"
import { attempt, type Context, lockNode, lockPool, valid } from "./nodes.ts"
import { online, refreshQueued } from "./placement.ts"
import { expireQueued } from "./queue.ts"
import {
  type Attempt,
  changed,
  event,
  lockProject,
  nodeActivity,
  nodeChanged,
  type Run,
  view,
} from "./records.ts"

export type Report<T> = { accepted: true; value: T } | { accepted: false; reason: "stale_attempt" }
async function stale(db: Database, ctx: Context, action: string): Promise<Report<never>> {
  await db.history(`stale_${action}`, ctx.r.run_id, ctx.a.attempt_id, ctx.a.node_id)
  return { accepted: false, reason: "stale_attempt" }
}

export async function started(
  db: Database,
  peer: NodePeer,
  attemptId: string,
  jobId: string,
): Promise<Report<RunView>> {
  const n = await lockNode(db, peer)
  const ctx = await attempt(db, attemptId, n.node_id)
  const { a, r } = ctx
  parse(id, jobId)
  if (
    !valid(ctx) ||
    !a.intent_at ||
    a.fence_receipt ||
    a.destruction_receipt ||
    n.state === "quarantined"
  )
    return stale(db, ctx, "start")
  if (r.job_id) {
    requireState(r.job_id === jobId, 409, "job_conflict")
    return { accepted: true, value: view(r) }
  }
  const row = await db.one<Run>(
    `UPDATE sc_runs SET state=CASE WHEN canceled_at IS NULL THEN 'running' ELSE 'canceling' END,
 started_at=clock_timestamp(),job_id=$2,revision=revision+1 WHERE run_id=$1 RETURNING *`,
    [r.run_id, jobId],
  )
  return { accepted: true, value: await changed(db, row) }
}

export async function renew(db: Database, peer: NodePeer, attemptId: string): Promise<Report<string>> {
  const n = await lockNode(db, peer)
  const ctx = await attempt(db, attemptId, n.node_id)
  const { a, r, p, now } = ctx
  if (
    !valid(ctx) ||
    !online(n, now) ||
    n.state === "quarantined" ||
    !a.intent_at ||
    a.fence_receipt ||
    a.destruction_receipt ||
    !n.inventory ||
    !a.stop_at ||
    !eligible(p.policy, n.profile, n.inventory, p.approval, +a.stop_at) ||
    p.paused.includes("isolation") ||
    (r.volume_id && (p.paused.includes("storage") || !n.inventory.storage)) ||
    r.state !== "running" ||
    p.frozen
  )
    return stale(db, ctx, "renew")
  const [next] = await db.rows<Attempt>(
    `UPDATE sc_attempts SET lease_until=least(stop_at,clock_timestamp()+$2*interval '1 second')
 WHERE attempt_id=$1 AND lease_until>clock_timestamp() RETURNING *`,
    [attemptId, leaseSeconds],
  )
  if (!next) return stale(db, ctx, "renew")
  return { accepted: true, value: next.lease_until.toISOString() }
}

// Storage publishes immutable content by digest. The authoritative pointer
// advances only while the generation and current lease both match. Adapters
// must never expose an independently writable mutable path to a node.
export async function publishVolume(
  db: Database,
  peer: NodePeer,
  attemptId: string,
  generation: string,
  expected: string | null,
  head: string,
) {
  const n = await lockNode(db, peer)
  const ctx = await attempt(db, attemptId, n.node_id)
  const { a, r, p, now } = ctx
  requireState(
    valid(ctx) &&
      online(n, now) &&
      n.state !== "quarantined" &&
      !p.frozen &&
      r.volume_id &&
      r.state === "running" &&
      !!a.intent_at &&
      !a.fence_receipt &&
      !a.destruction_receipt &&
      !p.paused.includes("isolation") &&
      n.inventory?.storage === true &&
      a.stop_at &&
      eligible(p.policy, n.profile, n.inventory, p.approval, +a.stop_at) &&
      generation === a.generation &&
      !p.paused.includes("storage"),
    409,
    "fenced",
  )
  const row = await db.one<{ revision: string }>(
    `UPDATE sc_volumes SET head=$4,revision=revision+1
 WHERE project_id=$1 AND volume_id=$2 AND generation=$3 AND head IS NOT DISTINCT FROM $5
 AND EXISTS(SELECT FROM sc_attempts WHERE attempt_id=$6 AND lease_until>clock_timestamp()) RETURNING revision`,
    [r.project_id, r.volume_id, generation, parse(digest, head), expected, attemptId],
    409,
    "fenced",
  )
  await event(db, r.project_id, "volume", r.volume_id, row.revision)
  return row.revision
}

export interface FenceProof {
  attemptId: string
  projectId: string
  volumeId: string
  generation: string
  receipt: string
  method: "storage_revoked" | "powered_off_unmounted"
}
// This is a privileged storage/management-plane acknowledgement, never a
// node report. The provider must independently verify any external mount.
export async function fence(db: Database, proof: FenceProof) {
  const { r, a } = await attempt(db, proof.attemptId)
  parse(id, proof.receipt)
  requireState(
    (proof.method === "storage_revoked" || proof.method === "powered_off_unmounted") &&
      !!r.volume_id &&
      !!a.generation &&
      proof.projectId === r.project_id &&
      proof.volumeId === r.volume_id &&
      proof.generation === a.generation,
    409,
    "fence_mismatch",
  )
  if (a.fence_receipt === proof.receipt) return
  requireState(
    !a.closed_at && !a.fence_receipt && a.attempt_id === r.attempt_id && a.intent_at,
    409,
    "fence_mismatch",
  )
  const { revision } = await db.one<{ revision: string }>(
    `UPDATE sc_volumes SET generation=generation+1,revision=revision+1
 WHERE project_id=$1 AND volume_id=$2 AND generation=$3 RETURNING revision`,
    [r.project_id, r.volume_id, a.generation],
    409,
    "fenced",
  )
  await db.client.query("UPDATE sc_attempts SET fence_receipt=$2 WHERE attempt_id=$1", [
    proof.attemptId,
    proof.receipt,
  ])
  await db.history(proof.method, a.attempt_id, proof.receipt, a.node_id)
  await event(db, r.project_id, "volume", r.volume_id, revision)
}

// Recorded by an authenticated platform verifier outside the reporting VM.
export async function attestDestruction(db: Database, attemptId: string, receipt: string) {
  const { a, r, p } = await attempt(db, attemptId)
  parse(id, receipt)
  requireState(
    p.policy.isolation === "hardware" && a.intent_at && r.attempt_id === a.attempt_id,
    409,
    "invalid_attempt",
  )
  if (a.destruction_receipt === receipt) return
  requireState(!a.closed_at && !a.destruction_receipt, 409, "destruction_mismatch")
  await db.client.query("UPDATE sc_attempts SET destruction_receipt=$2 WHERE attempt_id=$1", [
    attemptId,
    receipt,
  ])
  await db.history("destruction_confirmed", attemptId, receipt, a.node_id)
}

async function close(db: Database, ctx: Context, completion: Completion, source: "node" | "operator") {
  const { p, r, a } = ctx
  const c = parse(completionSchema, completion)
  requireState(
    !a.closed_at && a.intent_at && r.attempt_id === a.attempt_id && !r.cleanup,
    409,
    "stale_attempt",
  )
  requireState(!r.volume_id || a.fence_receipt, 409, "storage_proof_required")
  requireState(
    p.policy.isolation !== "hardware" ||
      (a.destruction_receipt && a.destruction_receipt === c.destructionReceipt),
    409,
    "destruction_proof_required",
  )
  requireState(
    c.durationMs === null || c.durationMs <= r.timeout_seconds * 1000,
    409,
    "duration_mismatch",
  )
  requireState(
    (c.outcome !== "succeeded" && !c.durationMs) || (r.job_id && r.started_at),
    409,
    "start_not_confirmed",
  )
  // Acknowledge cleanup even if the worker clock cannot be reconciled.
  // Keep the original receipt for review, and retain the admission hold.
  const observed = c.executionStartedAt === undefined ? undefined : new Date(c.executionStartedAt)
  const start = observed ?? r.started_at
  let duration = c.durationMs
  if (
    start &&
    duration !== null &&
    (!r.started_at ||
      start < r.created_at ||
      start < a.intent_at ||
      start > r.started_at ||
      +start + duration > +ctx.now)
  )
    duration = null
  await db.client.query(
    `UPDATE sc_attempts SET cleanup_receipt=$2,destruction_receipt=$3,completion=$4,closed_at=clock_timestamp(),
 resolution=$5 WHERE attempt_id=$1`,
    [a.attempt_id, c.cleanupReceipt, a.destruction_receipt, c, source],
  )
  const row = await db.one<Run>(
    `UPDATE sc_runs SET state=$2,cleanup=true,finished_at=clock_timestamp(),reason=$3,
 revision=revision+1,command=NULL WHERE run_id=$1 RETURNING *`,
    [r.run_id, c.outcome, duration === null ? "unknown_duration" : null],
  )
  await settle(db, row, duration, c.cleanupReceipt, c.cleanupMs, observed)
  await db.history(`cleanup_${source}`, a.attempt_id, c.cleanupReceipt, a.node_id)
  await nodeActivity(db, r.project_id, a.node_id)
  return changed(db, row)
}

export async function finish(
  db: Database,
  peer: NodePeer,
  attemptId: string,
  completion: Completion,
): Promise<Report<RunView>> {
  const n = await lockNode(db, peer)
  const ctx = await attempt(db, attemptId, n.node_id)
  if (!valid(ctx) || n.state === "quarantined" || !online(n, ctx.now)) return stale(db, ctx, "finish")
  return { accepted: true, value: await close(db, ctx, completion, "node") }
}

export async function resolve(db: Database, attemptId: string, completion: Completion) {
  const ctx = await attempt(db, attemptId)
  requireState(ctx.r.state === "recovery", 409, "not_recovering")
  return close(db, ctx, completion, "operator")
}

async function quarantine(db: Database, nodeId: string) {
  const updated = await db.client.query(
    "UPDATE sc_nodes SET state='quarantined',inventory=NULL WHERE node_id=$1 AND state<>'quarantined'",
    [nodeId],
  )
  if (updated.rowCount) await nodeChanged(db, nodeId)
}

async function recover(db: Database, ctx: Context, reason: string) {
  const { a, r, now } = ctx
  if (r.attempt_id !== a.attempt_id || a.closed_at || r.cleanup || r.state === "recovery") return false
  if (!a.intent_at) {
    // No command or storage grant could have left the control plane.
    await db.client.query(
      "UPDATE sc_attempts SET closed_at=clock_timestamp(),resolution='not_started' WHERE attempt_id=$1",
      [a.attempt_id],
    )
    const row = await db.one<Run>(
      `UPDATE sc_runs SET state='queued',attempt_id=NULL,node_id=NULL,
   reason='waiting_for_capacity',revision=revision+1 WHERE run_id=$1 RETURNING *`,
      [r.run_id],
    )
    if (r.canceled_at || r.deadline <= now) await expireQueued(db, row.run_id, !!r.canceled_at)
    else await changed(db, row)
    await nodeActivity(db, r.project_id, a.node_id)
  } else {
    const next = await db.one<Run>(
      "UPDATE sc_runs SET state='recovery',reason=$2,revision=revision+1 WHERE run_id=$1 RETURNING *",
      [r.run_id, reason],
    )
    await changed(db, next)
    await quarantine(db, a.node_id)
  }
  await db.history(reason, r.run_id, a.attempt_id, a.node_id)
  return true
}

export async function abandon(db: Database, peer: NodePeer, attemptId: string) {
  const n = await lockNode(db, peer)
  const ctx = await attempt(db, attemptId, n.node_id)
  requireState(!ctx.a.intent_at && !ctx.a.closed_at, 409, "start_possible")
  return recover(db, ctx, "offer_returned")
}

export async function freeze(db: Database, poolId: string, frozen: boolean, evidence: string) {
  parse(id, evidence)
  requireState(typeof frozen === "boolean", 400, "invalid_request")
  await lockPool(db, poolId)
  // Intake can run concurrently with scheduling. First fence every project
  // in this pool, then take inventory using the next READ COMMITTED snapshot.
  await db.rows("SELECT project_id FROM sc_projects WHERE pool_id=$1 ORDER BY project_id FOR UPDATE", [
    poolId,
  ])
  const active = await db.rows<{ attempt_id: string }>(
    `SELECT attempt_id FROM sc_attempts JOIN sc_nodes USING(node_id)
 WHERE pool_id=$1 AND closed_at IS NULL ORDER BY attempt_id`,
    [poolId],
  )
  const uncertain = await db.rows<Run>(
    `SELECT r.* FROM sc_runs r JOIN sc_projects p USING(project_id)
    LEFT JOIN sc_attempts a ON a.attempt_id=r.attempt_id
    WHERE p.pool_id=$1 AND NOT r.cleanup AND a.intent_at IS NULL ORDER BY r.run_id`,
    [poolId],
  )
  requireState(
    frozen || (!active.length && uncertain.every((r) => r.state !== "recovery")),
    409,
    "reconciliation_required",
  )
  await db.client.query("UPDATE sc_pools SET frozen=$2 WHERE pool_id=$1", [poolId, frozen])
  if (frozen) {
    // A restored primary can predate the last handoff, even if a restored
    // record still appears queued. Require external reconciliation first.
    for (const r of uncertain) {
      if (r.state === "recovery") continue
      const next = await db.one<Run>(
        `UPDATE sc_runs SET state='recovery',reason='restore_uncertain',
        revision=revision+1 WHERE run_id=$1 RETURNING *`,
        [r.run_id],
      )
      await changed(db, next)
    }
    for (const a of active) await recover(db, await attempt(db, a.attempt_id), "control_failover")
    const nodes = await db.rows<{ node_id: string }>("SELECT node_id FROM sc_nodes WHERE pool_id=$1", [
      poolId,
    ])
    for (const n of nodes) await quarantine(db, n.node_id)
  }
  await db.history(frozen ? "freeze" : "unfreeze", poolId, evidence)
}

export type RestoreProof = {
  inventoryReceipt: string
  storage?: { receipt: string; revokedThrough: string }
} & (
  | { result: "never_started" }
  | { result: "interrupted"; cleanupReceipt: string; destructionReceipt?: string }
)

// This path applies only to a restored record without durable start intent.
// Even a negative determination needs an independent inventory receipt.
export async function reconcileRestore(
  db: Database,
  projectId: string,
  runId: string,
  proof: RestoreProof,
) {
  const { pool_id } = await db.one<{ pool_id: string }>(
    "SELECT pool_id FROM sc_projects WHERE project_id=$1",
    [projectId],
  )
  await lockPool(db, pool_id)
  const p = await lockProject(db, projectId)
  const r = await db.one<Run>(
    `SELECT r.* FROM sc_runs r LEFT JOIN sc_attempts a ON r.attempt_id=a.attempt_id
    WHERE r.project_id=$1 AND r.run_id=$2 AND r.state='recovery' AND a.intent_at IS NULL FOR UPDATE OF r`,
    [projectId, runId],
    409,
    "not_recovering",
  )
  requireState(
    p.frozen && (proof.result === "never_started" || proof.result === "interrupted"),
    409,
    "invalid_recovery",
  )
  parse(id, proof.inventoryReceipt)
  if (r.volume_id) {
    const storage = proof.storage
    requireState(
      storage && /^(0|[1-9][0-9]{0,17})$/.test(storage.revokedThrough),
      409,
      "storage_proof_required",
    )
    const v = await db.one<{ revision: string }>(
      `UPDATE sc_volumes SET generation=$3::bigint+1,revision=revision+1
      WHERE project_id=$1 AND volume_id=$2 AND generation<=$3 RETURNING revision`,
      [projectId, r.volume_id, storage.revokedThrough],
      409,
      "fence_mismatch",
    )
    await db.history("restore_fenced", runId, parse(id, storage.receipt))
    await event(db, projectId, "volume", r.volume_id, v.revision)
  }
  await db.history(`restore_${proof.result}`, runId, proof.inventoryReceipt)
  if (r.attempt_id) {
    await db.client.query(
      "UPDATE sc_attempts SET closed_at=clock_timestamp(),resolution=$2 WHERE attempt_id=$1",
      [r.attempt_id, proof.result],
    )
    if (r.node_id) await nodeActivity(db, r.project_id, r.node_id)
  }
  if (proof.result === "never_started") {
    const next = await db.one<Run>(
      `UPDATE sc_runs SET state='queued',node_id=NULL,attempt_id=NULL,reason='waiting_for_capacity',
     revision=revision+1 WHERE run_id=$1 AND command IS NOT NULL RETURNING *`,
      [runId],
      409,
      "start_possible",
    )
    if (r.canceled_at || r.deadline <= (await db.now())) return expireQueued(db, runId, !!r.canceled_at)
    return changed(db, next)
  }
  if (p.policy.isolation === "hardware") {
    requireState(proof.destructionReceipt, 409, "destruction_proof_required")
    await db.history("restore_destroyed", runId, parse(id, proof.destructionReceipt))
  }
  await db.history("restore_cleanup", runId, parse(id, proof.cleanupReceipt))
  const row = await db.one<Run>(
    `UPDATE sc_runs SET state='interrupted',cleanup=true,finished_at=clock_timestamp(),
    command=NULL,reason='unknown_duration',revision=revision+1 WHERE run_id=$1 RETURNING *`,
    [runId],
  )
  await settle(db, row, null, proof.cleanupReceipt)
  return changed(db, row)
}

export async function sweep(db: Database, limit: number) {
  let count = 0
  // Stable lock order across sweepers. Recheck each candidate after locking,
  // since a competing claim, renew, cancel, or finish may have committed.
  const pools = await db.rows<{ pool_id: string }>(
    `SELECT pool_id FROM sc_pools p
 WHERE EXISTS(SELECT FROM sc_nodes n LEFT JOIN sc_attempts a ON a.node_id=n.node_id AND a.closed_at IS NULL
 LEFT JOIN sc_runs r ON r.run_id=a.run_id WHERE n.pool_id=p.pool_id AND (
 (n.state IN ('ready','draining') AND n.seen_at<=clock_timestamp()-$1*interval '1 second')
 OR (r.state<>'recovery' AND (a.lease_until<=clock_timestamp() OR n.state='quarantined'))))
 OR EXISTS(SELECT FROM sc_projects c JOIN sc_runs r USING(project_id) WHERE c.pool_id=p.pool_id AND
 r.state='queued' AND r.deadline<=statement_timestamp()) ORDER BY pool_id LIMIT $2 FOR NO KEY UPDATE SKIP LOCKED`,
    [heartbeatSeconds, limit],
  )
  for (const pool of pools) {
    const expired = await db.rows<{ node_id: string }>(
      `SELECT node_id FROM sc_nodes WHERE pool_id=$1 AND state IN ('ready','draining')
   AND seen_at<=clock_timestamp()-$2*interval '1 second' ORDER BY node_id LIMIT $3`,
      [pool.pool_id, heartbeatSeconds, limit - count],
    )
    for (const n of expired) {
      await quarantine(db, n.node_id)
      count++
    }
    const pending = await db.rows<{ attempt_id: string }>(
      `SELECT a.attempt_id FROM sc_attempts a JOIN sc_nodes n USING(node_id)
   JOIN sc_runs r ON r.run_id=a.run_id WHERE n.pool_id=$1 AND a.closed_at IS NULL AND r.state<>'recovery'
   AND (a.lease_until<=clock_timestamp() OR n.state='quarantined') ORDER BY a.lease_until LIMIT $2`,
      [pool.pool_id, limit - count],
    )
    for (const item of pending) {
      const ctx = await attempt(db, item.attempt_id)
      if (await recover(db, ctx, "lease_lost")) count++
    }
    const queued = await db.rows<Pick<Run, "run_id" | "project_id">>(
      `SELECT r.run_id,r.project_id FROM sc_runs r JOIN sc_projects p USING(project_id)
   WHERE pool_id=$1 AND state='queued' AND deadline<=statement_timestamp() ORDER BY deadline LIMIT $2`,
      [pool.pool_id, limit - count],
    )
    for (const item of queued) {
      await lockProject(db, item.project_id)
      const current = await db.rows(
        "SELECT FROM sc_runs WHERE run_id=$1 AND state='queued' AND deadline<=clock_timestamp()",
        [item.run_id],
      )
      if (current.length) {
        await expireQueued(db, item.run_id, false)
        count++
      }
    }
    if (count >= limit) break
  }
  if (count < limit) count += await refreshQueued(db, limit - count)
  return count
}
