// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises"
import { schedulerSchemaVersion } from "@sandbox/control"
import { Pool, type PoolClient } from "pg"
import { hash, Problem } from "./common.ts"

export function connect(connectionString: string) {
  const url = new URL(connectionString)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (
    !["postgresql:", "postgres:"].includes(url.protocol) ||
    url.search ||
    url.hash ||
    !url.hostname ||
    !url.username ||
    url.pathname.length < 2
  ) {
    throw new Error("Invalid PostgreSQL configuration")
  }
  const pool = new Pool({
    connectionString,
    ssl: local ? false : { rejectUnauthorized: true },
    max: 12,
    connectionTimeoutMillis: 1500,
    idleTimeoutMillis: 10000,
    statement_timeout: 5000,
    idle_in_transaction_session_timeout: 10000,
    query_timeout: 6500,
    application_name: "sandbox-control-plane",
  })
  // pg-pool removes its idle error listener while a client is checked out.
  // A lost socket rejects the query AND emits an error on that client. Keep
  // the process alive so the transaction can report an uncertain commit.
  const interrupted = () => console.error("PostgreSQL connection interrupted")
  pool.on("error", interrupted)
  pool.on("acquire", (client) => client.on("error", interrupted))
  pool.on("release", (_error, client) => client.off("error", interrupted))
  return pool
}

export async function transaction<T>(
  pool: Pool,
  task: (client: PoolClient) => Promise<T>,
  readOnly = false,
) {
  const client = await pool.connect()
  let discard = false
  try {
    await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN")
    await client.query("SET LOCAL lock_timeout = '1500ms'")
    const result = await task(client)
    try {
      const result = await client.query("COMMIT")
      if (result.command !== "COMMIT") throw new Error("Transaction was not committed")
    } catch {
      discard = true
      throw new Problem(503, readOnly ? "state_unavailable" : "unknown_outcome")
    }
    return result
  } catch (error) {
    if (!discard) {
      try {
        await client.query("ROLLBACK")
      } catch {
        discard = true
      }
    }
    if (error instanceof Error && "code" in error && error.code === "23505")
      throw new Problem(409, "conflict")
    throw error
  } finally {
    client.release(discard)
  }
}

const migrations = ["001_control.sql", "002_run_index.sql", "003_transfers.sql"]

export const controlSchemaVersion = migrations.length

export async function ready(pool: Pool) {
  const { rows } = await pool.query<{ version: number; read_only: boolean; scheduler: number[] }>(
    `SELECT version, ARRAY(SELECT version FROM sc_schema ORDER BY version) AS scheduler,
      pg_is_in_recovery() OR current_setting('transaction_read_only')::boolean AS read_only
     FROM cp_migrations ORDER BY version`,
  )
  const scheduler = rows[0]?.scheduler ?? []
  if (
    scheduler.length !== schedulerSchemaVersion ||
    scheduler.some((version, i) => version !== i + 1) ||
    rows.length !== migrations.length ||
    rows.some(({ version }, i) => version !== i + 1)
  )
    throw new Problem(503, "migration_required")
  if (rows.some((row) => row.read_only)) throw new Problem(503, "state_unavailable")
}

export async function migrate(pool: Pool, installScheduler?: (client: PoolClient) => Promise<void>) {
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(783611240)")
    await db.query(
      "CREATE TABLE IF NOT EXISTS cp_migrations (version integer PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    )
    const applied = await db.query<{ version: number; digest: string }>(
      "SELECT version,digest FROM cp_migrations ORDER BY version",
    )
    if (applied.rows.length > migrations.length) throw new Error("Newer database version")
    for (const [i, file] of migrations.entries()) {
      const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8")
      const digest = hash(sql)
      const row = applied.rows[i]
      if (row) {
        if (row.version !== i + 1 || row.digest !== digest)
          throw new Error("Inconsistent migration history")
        continue
      }
      await db.query(sql)
      await db.query("INSERT INTO cp_migrations(version,digest) VALUES ($1,$2)", [i + 1, digest])
    }
    if (installScheduler) await installScheduler(db)
  })
}
