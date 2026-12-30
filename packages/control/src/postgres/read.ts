// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac } from "node:crypto"
import {
  type Actor,
  type Change,
  type NodeView,
  type Projection,
  type ProjectPolicy,
  type RunView,
  requireState,
  type UsageView,
} from "../domain/model.ts"
import { heartbeatSeconds } from "../domain/policy.ts"
import { id, key, limitSchema, parse } from "../validation.ts"
import { type Database, hash } from "./database.ts"
import { type Summary, view } from "./records.ts"

export async function receipt(db: Database, actor: Actor, k: string, fingerprint?: string) {
  const [row] = await db.rows<{ response: RunView; fingerprint: string }>(
    `SELECT response,fingerprint FROM sc_receipts
 WHERE project_id=$1 AND credential_id=$2 AND key_hash=$3`,
    [actor.projectId, actor.credentialId, hash(parse(key, k))],
  )
  requireState(!row || !fingerprint || fingerprint === row.fingerprint, 409, "idempotency_conflict")
  return row?.response
}
const runColumns = `project_id,run_id,operation_id,state,created_at,deadline,revision,cleanup,
 volume_id,node_id,job_id,cpus,memory_mb,timeout_seconds,started_at,finished_at,reason`

export async function getRun(db: Database, project: string, runId: string) {
  return db.one<Summary & { credential_id: string }>(
    `SELECT ${runColumns},credential_id FROM sc_runs WHERE project_id=$1 AND run_id=$2`,
    [project, runId],
  )
}
export async function runs(db: Database, project: string, limit = 100, before?: string) {
  const result = await db.rows<Summary>(
    `SELECT ${runColumns} FROM sc_runs WHERE project_id=$1 AND
 ($2::text IS NULL OR (created_at,run_id) < (SELECT created_at,run_id FROM sc_runs WHERE project_id=$1 AND run_id=$2))
 ORDER BY created_at DESC,run_id DESC LIMIT $3`,
    [project, before, parse(limitSchema, limit)],
  )
  return result.map(view)
}
export async function nodes(db: Database, project: string) {
  return db.rows<NodeView>(
    `SELECT n.node_id AS "nodeId",n.revision+coalesce(a.changes,0) AS revision,
 CASE WHEN n.state='ready' AND (pool.frozen OR n.seen_at <= clock_timestamp()-$2*interval '1 second')
 THEN 'offline' ELSE n.state END AS state,(n.profile->>'capacity')::int AS capacity,
 (SELECT count(*)::int FROM sc_runs r WHERE r.node_id=n.node_id AND NOT r.cleanup AND r.project_id=$1) AS active
 FROM sc_projects p JOIN sc_pools pool USING(pool_id) JOIN sc_nodes n USING(pool_id)
 LEFT JOIN sc_node_activity a ON a.project_id=p.project_id AND a.node_id=n.node_id
 WHERE p.project_id=$1 ORDER BY n.node_id`,
    [project, heartbeatSeconds],
  )
}
export async function usage(db: Database, projectId: string): Promise<UsageView> {
  const [row] = await db.rows<{
    spent: string
    reserved: string
    policy: ProjectPolicy
    unknown: number
  }>(
    `SELECT spent,reserved,policy,
 (SELECT count(*)::int FROM sc_usage u WHERE u.project_id=$1 AND disposition='unknown'
 AND NOT EXISTS(SELECT FROM sc_usage x WHERE x.project_id=$1 AND x.reverses=u.entry_id)) AS unknown
 FROM sc_projects WHERE project_id=$1`,
    [projectId],
  )
  const reservedMicros = Number(row?.reserved ?? 0),
    spentMicros = Number(row?.spent ?? 0)
  const softLimitMicros = row?.policy.softLimitMicros ?? 0,
    hardLimitMicros = row?.policy.hardLimitMicros ?? 0
  return {
    projectId,
    spentMicros,
    reservedMicros,
    softLimitMicros,
    hardLimitMicros,
    unknown: row?.unknown ?? 0,
    warning: !!row && reservedMicros + spentMicros >= softLimitMicros,
    blocked: reservedMicros + spentMicros >= hardLimitMicros,
  }
}

interface Stream {
  seq: string
  floor: string
  salt: string
}
async function stream(db: Database, project: string, scope: string) {
  requireState(scope.length > 0 && scope.length <= 2048, 403, "missing_scope")
  const [s] = await db.rows<Stream>("SELECT * FROM sc_streams WHERE project_id=$1", [project])
  return {
    end: BigInt(s?.seq ?? 0),
    floor: BigInt(s?.floor ?? 0),
    cursor: (seq: bigint) => {
      const signature = createHmac("sha256", s?.salt ?? "unconfigured")
        .update(JSON.stringify([project, scope, String(seq)]))
        .digest("base64url")
      return `${seq}.${signature}`
    },
  }
}
export async function projection(
  db: Database,
  projectId: string,
  authzVersion: string,
): Promise<Projection> {
  const start = await stream(db, projectId, authzVersion)
  const cursor = start.cursor(start.end)
  const result = {
    projectId,
    authzVersion,
    cursor,
    runs: await runs(db, projectId),
    nodes: await nodes(db, projectId),
    usage: await usage(db, projectId),
  }
  // In READ COMMITTED, detect a concurrent publish across the constituent reads.
  const end = await stream(db, projectId, authzVersion)
  requireState(cursor === end.cursor(end.end), 409, "projection_changed")
  return result
}

export async function events(
  db: Database,
  projectId: string,
  authzVersion: string,
  cursor: string,
  limit = 100,
): Promise<Change[]> {
  const s = await stream(db, projectId, authzVersion)
  requireState(/^\d{1,19}\.[\w-]{43}$/.test(cursor), 410, "cursor_expired")
  const seq = BigInt(cursor.slice(0, cursor.indexOf(".")))
  requireState(s.cursor(seq) === cursor && seq >= s.floor && seq <= s.end, 410, "cursor_expired")
  const rows = await db.rows<{
    seq: string
    entity: Change["entity"]
    resource_id: string
    revision: string
    kind: Change["kind"]
  }>("SELECT * FROM sc_events WHERE project_id=$1 AND seq>$2 AND seq<=$3 ORDER BY seq LIMIT $4", [
    projectId,
    seq.toString(),
    s.end.toString(),
    parse(limitSchema, limit),
  ])
  requireState(rows.length === Math.min(limit, Number(s.end - seq)), 410, "event_gap")
  return rows.map((row, i) => {
    const n = seq + BigInt(i + 1)
    requireState(BigInt(row.seq) === n, 410, "event_gap")
    return {
      id: s.cursor(n),
      previous: s.cursor(n - 1n),
      projectId,
      authzVersion,
      entity: row.entity,
      resourceId: row.resource_id,
      revision: row.revision,
      kind: row.kind,
    }
  })
}

export interface Delivery {
  projectId: string
  seq: string
  deliveryId: string
  resourceId: string
  entity: Change["entity"]
  revision: string
  kind: Change["kind"]
}
export async function outbox(db: Database, limit = 100) {
  return db.rows<Delivery>(
    `WITH due AS (
 SELECT project_id,seq FROM sc_events WHERE delivered_at IS NULL AND (retry_at IS NULL OR retry_at <= clock_timestamp())
 ORDER BY created_at,project_id,seq LIMIT $1 FOR UPDATE SKIP LOCKED
 ) UPDATE sc_events e SET delivery_id=gen_random_uuid(),retry_at=clock_timestamp()+interval '30 seconds'
 FROM due WHERE e.project_id=due.project_id AND e.seq=due.seq
 RETURNING e.project_id AS "projectId",e.seq,e.delivery_id AS "deliveryId",e.resource_id AS "resourceId",e.entity,e.revision,e.kind`,
    [parse(limitSchema, limit)],
  )
}
export async function acknowledge(db: Database, item: Delivery) {
  const result = await db.client.query(
    `UPDATE sc_events SET delivered_at=coalesce(delivered_at,clock_timestamp())
 WHERE project_id=$1 AND seq=$2 AND delivery_id=$3`,
    [item.projectId, item.seq, parse(id, item.deliveryId)],
  )
  requireState(result.rowCount === 1, 409, "stale_delivery")
}
export async function pruneEvents(db: Database, projectId: string, through: string) {
  requireState(/^[1-9]\d{0,18}$/.test(through), 400, "invalid_cursor")
  const { floor, seq } = await db.one<Stream>(
    "SELECT * FROM sc_streams WHERE project_id=$1 FOR UPDATE",
    [projectId],
  )
  requireState(BigInt(through) <= BigInt(seq) && BigInt(through) >= BigInt(floor), 409, "invalid_cursor")
  const result = await db.client.query(
    "DELETE FROM sc_events WHERE project_id=$1 AND seq<=$2 AND delivered_at IS NOT NULL",
    [projectId, through],
  )
  requireState(BigInt(result.rowCount ?? 0) === BigInt(through) - BigInt(floor), 409, "delivery_pending")
  await db.client.query("UPDATE sc_streams SET floor=$2 WHERE project_id=$1", [projectId, through])
}
