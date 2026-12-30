// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, randomUUID } from "node:crypto"
import type { Pool, PoolClient, QueryResultRow } from "pg"
import { requireState, SchedulerError } from "../domain/model.ts"

export function hash(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex")
}
export function unique(prefix: string) {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`
}

export async function transaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  snapshot = false,
): Promise<T> {
  const client = await pool.connect()
  let discard = false
  let committing = false
  try {
    await client.query(snapshot ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN")
    await client.query(
      "SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout='15s'",
    )
    const result = await work(client)
    committing = true
    const commit = await client.query("COMMIT")
    requireState(commit.command === "COMMIT", 503, "unknown_outcome")
    return result
  } catch (error) {
    if (committing) {
      discard = true
      throw new SchedulerError(503, "unknown_outcome")
    }
    try {
      await client.query("ROLLBACK")
    } catch {
      discard = true
    }
    throw error
  } finally {
    client.release(discard)
  }
}

export class Database {
  readonly client: PoolClient
  constructor(client: PoolClient) {
    this.client = client
  }
  async rows<T extends QueryResultRow>(sql: string, args: unknown[] = []): Promise<T[]> {
    return (await this.client.query<T>(sql, args)).rows
  }
  async one<T extends QueryResultRow>(
    sql: string,
    args: unknown[] = [],
    status = 404,
    code = "not_found",
  ): Promise<T> {
    const [row] = await this.rows<T>(sql, args)
    requireState(row, status, code)
    return row
  }
  async now() {
    return (await this.one<{ now: Date }>("SELECT clock_timestamp() AS now")).now
  }
  async history(action: string, resourceId: string, evidence: string, nodeId?: string) {
    await this.client.query(
      "INSERT INTO sc_history(action,resource_id,evidence,node_id) VALUES($1,$2,$3,$4)",
      [action, resourceId, evidence, nodeId],
    )
  }
}
