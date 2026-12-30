// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import { installScheduler } from "@sandbox/control"
import { Pool } from "pg"
import { migrate } from "../src/index.ts"

export { getRequestListener } from "@hono/node-server"

// Use the application's own adapters and an isolated schema for the SDK driver.
export async function queueDatabase(connectionString: string) {
  const url = new URL(connectionString)
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    url.searchParams.has("host") ||
    url.searchParams.has("hostaddr")
  ) {
    throw new Error("Use a disposable loopback PostgreSQL instance")
  }
  const schema = `teamload_${randomUUID().replaceAll("-", "")}`
  const admin = new Pool({ connectionString, max: 1 })
  const pool = new Pool({ connectionString, max: 6, options: `-c search_path=${schema}` })
  let created = false
  async function close() {
    try {
      await pool.end()
      if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    } finally {
      await admin.end()
    }
  }
  try {
    await admin.query(`CREATE SCHEMA ${schema}`)
    created = true
    await migrate(pool, installScheduler)
    return { pool, close }
  } catch (error) {
    await close()
    throw error
  }
}
