// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import { type Page, page } from "./common.ts"
import { transaction } from "./database.ts"

export interface Audit {
  organizationId: string
  projectId?: string
  actorId: string
  delegation: string
  action: string
  operationId: string
  resourceId: string
  policyVersion: string
  reason?: string
  result?: "accepted" | "denied" | "completed"
}

export async function audit(db: PoolClient, entry: Audit) {
  await db.query(
    `INSERT INTO cp_audit(id,organization_id,project_id,actor_id,delegation,action,resource_id,
    operation_id,policy_version,reason,result) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      randomUUID(),
      entry.organizationId,
      entry.projectId ?? null,
      entry.actorId,
      entry.delegation,
      entry.action,
      entry.resourceId,
      entry.operationId,
      entry.policyVersion,
      entry.reason ?? "authorized",
      entry.result ?? "completed",
    ],
  )
}

const fields = `a.id,a.organization_id AS "organizationId",a.project_id AS "projectId",a.actor_id AS "actorId",
 a.delegation,a.action,a.resource_id AS "resourceId",a.operation_id AS "operationId",a.policy_version AS "policyVersion",
 a.reason,a.result,a.created_at AS "createdAt"`

export async function auditPage(
  db: PoolClient,
  projectId: string,
  pagination: Page,
  operationId?: string,
) {
  const { cursor, limit } = pagination
  const rows = await db.query<Audit & { id: string }>(
    `SELECT ${fields} FROM cp_audit a
    WHERE a.project_id=$1 AND ($2::text IS NULL OR a.seq<(SELECT seq FROM cp_audit WHERE project_id=$1 AND id=$2))
    AND ($3::text IS NULL OR a.operation_id=$3) ORDER BY a.seq DESC LIMIT $4`,
    [projectId, cursor ?? null, operationId ?? null, limit + 1],
  )
  return page(rows.rows, limit, (row) => row.id)
}

// Delivery is at least once. A failed archive write or uncertain commit leaves
// the local outbox intact. The independent database deduplicates on audit ID.
export async function deliverAudit(source: Pool, archive: Pool) {
  return transaction(source, async (db) => {
    const { rows } = await db.query<Audit & { id: string; seq: string }>(`SELECT ${fields},d.seq
      FROM cp_delivery d JOIN cp_audit a ON d.seq=a.seq ORDER BY d.seq LIMIT 100 FOR UPDATE OF d SKIP LOCKED`)
    if (!rows.length) return 0
    const records = rows.map(({ seq: _, ...record }) => record)
    const payload = [JSON.stringify(records)]
    await transaction(archive, async (destination) => {
      await destination.query(
        `INSERT INTO sandbox_audit_archive(id,record)
         SELECT record->>'id',record FROM jsonb_array_elements($1::jsonb) AS record
         ON CONFLICT(id) DO NOTHING`,
        payload,
      )
      // An ID alone cannot prove that the destination retained the same event.
      // Compare both JSONB representations on the same server, without granting
      // the worker access to the records of other projects.
      const matched = await destination.query(
        `SELECT 1 FROM jsonb_array_elements($1::jsonb) AS expected(record)
         JOIN sandbox_audit_receipts r ON r.id=(expected.record->>'id')
          AND r.record_digest=sha256(convert_to(expected.record::text, 'UTF8'))`,
        payload,
      )
      if (matched.rowCount !== rows.length) throw new Error("Audit archive receipt mismatch")
    })
    await db.query("DELETE FROM cp_delivery WHERE seq=ANY($1::bigint[])", [rows.map((row) => row.seq)])
    return rows.length
  })
}
