// SPDX-License-Identifier: AGPL-3.0-only

import { computeCost } from "../domain/cost.ts"
import {
  type Actor,
  type Gate,
  type ProjectPolicy,
  type RunInput,
  type RunView,
  requireState,
  type SharedApproval,
} from "../domain/model.ts"
import { admission, allocation, canReserve } from "../domain/policy.ts"
import {
  actorSchema,
  approvalSchema,
  gateSchema,
  id,
  parse,
  projectSchema,
  revision,
  runSchema,
  volumeSchema,
} from "../validation.ts"
import { type Database, hash, unique } from "./database.ts"
import { settle } from "./ledger.ts"
import { placementNodes, queuedReason, verifyProject } from "./placement.ts"
import { receipt } from "./read.ts"
import { balance, changed, event, lockProject, type Run, view } from "./records.ts"

export async function configure(db: Database, input: ProjectPolicy) {
  const p = parse(projectSchema, input)
  await db.client.query(
    `INSERT INTO sc_pools(pool_id,organization_id,trust_domain,isolation)
 VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [p.poolId, p.organizationId, p.trustDomain, p.isolation],
  )
  await db.one(
    `SELECT FROM sc_pools WHERE pool_id=$1 AND isolation=$2 AND
 (isolation='hardware' OR organization_id=$3 AND trust_domain=$4) FOR NO KEY UPDATE`,
    [p.poolId, p.isolation, p.organizationId, p.trustDomain],
    409,
    "pool_mismatch",
  )
  const row = await db.one<{ revision: string }>(
    `INSERT INTO sc_projects(project_id,pool_id,policy) VALUES($1,$2,$3)
 ON CONFLICT(project_id) DO UPDATE SET policy=excluded.policy,revision=sc_projects.revision+1
 WHERE sc_projects.pool_id=excluded.pool_id AND
 sc_projects.policy - ARRAY['maxConcurrent','maxQueued','hardLimitMicros','softLimitMicros','cpuSecondMicros','gibSecondMicros'] =
 excluded.policy - ARRAY['maxConcurrent','maxQueued','hardLimitMicros','softLimitMicros','cpuSecondMicros','gibSecondMicros']
 RETURNING revision`,
    [p.projectId, p.poolId, p],
    409,
    "policy_migration_required",
  )
  await db.client.query("INSERT INTO sc_streams(project_id) VALUES($1) ON CONFLICT DO NOTHING", [
    p.projectId,
  ])
  await event(db, p.projectId, "usage", p.projectId, row.revision)
}

export async function registerVolume(
  db: Database,
  volume: { projectId: string; volumeId: string; location: string },
) {
  const { projectId, volumeId, location } = parse(volumeSchema, volume)
  await lockProject(db, projectId)
  const row = await db.one<{ revision: string }>(
    `INSERT INTO sc_volumes(project_id,volume_id,location)
 VALUES($1,$2,$3) ON CONFLICT(project_id,volume_id) DO UPDATE SET location=excluded.location
 WHERE sc_volumes.location=excluded.location RETURNING revision`,
    [projectId, volumeId, location],
    409,
    "location_mismatch",
  )
  await event(db, projectId, "volume", volumeId, row.revision)
}

export async function review(db: Database, project: string, input: SharedApproval | null) {
  const p = await lockProject(db, project)
  requireState(p.policy.isolation === "hardware", 409, "dedicated_pool")
  const approval = input === null ? null : parse(approvalSchema, input)
  if (approval) admission(p.policy, [], approval, +(await db.now()))
  await db.client.query("UPDATE sc_projects SET approval=$2 WHERE project_id=$1", [project, approval])
  await db.history("shared_review", project, approval?.signedOffBy ?? "revoked")
  await balance(db, project, 0, 0)
}
export async function gate(
  db: Database,
  project: string,
  feature: Gate,
  pause: boolean,
  evidence: string,
) {
  parse(gateSchema, feature)
  parse(id, evidence)
  requireState(typeof pause === "boolean", 400, "invalid_request")
  await lockProject(db, project)
  await db.client.query(
    `UPDATE sc_projects SET paused=CASE WHEN $3 THEN array_append(array_remove(paused,$2),$2)
 ELSE array_remove(paused,$2) END WHERE project_id=$1`,
    [project, feature, pause],
  )
  await db.history((pause ? "pause_" : "resume_") + feature, project, evidence)
  await balance(db, project, 0, 0)
}

async function record(db: Database, actor: Actor, key: string, fingerprint: string, result: RunView) {
  await db.client.query(
    `INSERT INTO sc_receipts(project_id,credential_id,key_hash,fingerprint,operation_id,run_id,response)
 VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [
      actor.projectId,
      actor.credentialId,
      hash(key),
      fingerprint,
      result.operationId,
      result.runId,
      result,
    ],
  )
  await event(db, actor.projectId, "operation", result.operationId, "1")
  return result
}
export async function submit(
  db: Database,
  actor: Actor,
  key: string,
  input: RunInput,
  operationId?: string,
) {
  parse(actorSchema, actor)
  const value = parse(runSchema, input)
  const project = actor.projectId
  const p = await lockProject(db, project)
  const fingerprint = hash(["submit", value])
  const replay = await receipt(db, actor, key, fingerprint)
  if (replay) return replay
  verifyProject(p, !!value.volumeId, await db.now())
  const quota = allocation(p.policy, value as RunInput)
  const rates = { cpuSecondMicros: p.policy.cpuSecondMicros, gibSecondMicros: p.policy.gibSecondMicros }
  const reserve = computeCost(rates, quota, quota.timeoutSeconds * 1000).total
  requireState(
    canReserve(Number(p.spent), Number(p.reserved), reserve, p.policy.hardLimitMicros),
    429,
    "budget_exceeded",
  )
  let location: string | null = null
  if (value.volumeId) {
    const volume = await db.one<{ location: string }>(
      "SELECT location FROM sc_volumes WHERE project_id=$1 AND volume_id=$2 FOR UPDATE",
      [project, value.volumeId],
    )
    location = volume.location
    const busy = await db.rows(
      "SELECT FROM sc_runs WHERE project_id=$1 AND volume_id=$2 AND NOT cleanup",
      [project, value.volumeId],
    )
    requireState(!busy.length, 409, "volume_busy")
  }
  const { count, active, now } = await db.one<{ count: number; active: number; now: Date }>(
    `SELECT (count(*) FILTER (WHERE state='queued'))::int AS count,
    (count(*) FILTER (WHERE state<>'queued'))::int AS active,statement_timestamp() AS now
    FROM sc_runs WHERE project_id=$1 AND NOT cleanup`,
    [project],
  )
  requireState(count < p.policy.maxQueued, 429, "queue_full")
  // Submission already holds the project lock. Read capabilities without
  // taking a pool lock in reverse order. Claim always revalidates placement.
  const reason = queuedReason(
    p,
    {
      cpus: quota.cpus,
      memory_mb: quota.memoryMB,
      timeout_seconds: quota.timeoutSeconds,
      volume_id: value.volumeId ?? null,
      location,
    },
    active,
    active >= p.policy.maxConcurrent ? [] : await placementNodes(db, [p.pool_id]),
    now,
  )
  const row = await db.one<Run>(
    `INSERT INTO sc_runs(run_id,project_id,operation_id,credential_id,volume_id,command,cpus,
 memory_mb,timeout_seconds,image,rates,reserve,state,reason,deadline)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'queued',$14,clock_timestamp()+$13*interval '1 second')
 RETURNING *`,
    [
      unique("run"),
      project,
      parse(id, operationId ?? unique("op")),
      actor.credentialId,
      value.volumeId,
      JSON.stringify(value.command),
      quota.cpus,
      quota.memoryMB,
      quota.timeoutSeconds,
      p.policy.imageDigest,
      rates,
      reserve,
      value.queueSeconds ?? 300,
      reason,
    ],
  )
  await balance(db, project, reserve, 0)
  return record(db, actor, key, fingerprint, await changed(db, row))
}
export async function expireQueued(db: Database, runId: string, cancel: boolean) {
  const r = await db.one<Run>(
    `UPDATE sc_runs SET state=$2,reason=$3,cleanup=true,command=NULL,
 revision=revision+1,finished_at=clock_timestamp() WHERE run_id=$1 AND state='queued' RETURNING *`,
    [runId, cancel ? "canceled" : "timed_out", cancel ? "canceled_before_dispatch" : "queue_expired"],
    409,
    "already_assigned",
  )
  await settle(db, r, 0, r.operation_id)
  return changed(db, r)
}
export async function cancel(
  db: Database,
  actor: Actor,
  key: string,
  runId: string,
  expectedRevision?: string,
  operationId?: string,
) {
  parse(actorSchema, actor)
  parse(id, runId)
  if (expectedRevision !== undefined) parse(revision, expectedRevision)
  await lockProject(db, actor.projectId)
  const fingerprint = hash(["cancel", runId, expectedRevision])
  const replay = await receipt(db, actor, key, fingerprint)
  if (replay) return replay
  const r = await db.one<Run>("SELECT * FROM sc_runs WHERE project_id=$1 AND run_id=$2 FOR UPDATE", [
    actor.projectId,
    runId,
  ])
  requireState(
    expectedRevision === undefined || r.revision === expectedRevision,
    412,
    "revision_mismatch",
  )
  let result = view(r)
  if (r.state === "queued") result = await expireQueued(db, runId, true)
  else if (!r.cleanup && !r.canceled_at) {
    const next = await db.one<Run>(
      `UPDATE sc_runs SET state=CASE WHEN state='recovery' THEN state ELSE 'canceling' END,
   reason='stop_requested',canceled_at=clock_timestamp(),revision=revision+1 WHERE run_id=$1 RETURNING *`,
      [runId],
    )
    result = await changed(db, next)
  }
  return record(db, actor, key, fingerprint, {
    ...result,
    operationId: parse(id, operationId ?? unique("op")),
  })
}
