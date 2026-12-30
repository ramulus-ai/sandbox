// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Pool } from "pg"
import { deliverAudit } from "../src/audit.ts"

export async function auditDrill({ pool: owner, port }: { pool: Pool; port: number }) {
  const migration = await readFile(new URL("../migrations/retention.sql", import.meta.url), "utf8")
  await owner.query(migration)
  const password = randomBytes(32).toString("hex")
  await owner.query(`CREATE ROLE drill_writer LOGIN PASSWORD '${password}';
    GRANT USAGE ON SCHEMA public TO drill_writer;
    GRANT INSERT(id,record),SELECT(id) ON sandbox_audit_archive TO drill_writer;
    GRANT SELECT ON sandbox_audit_receipts TO drill_writer`)
  const retained = new Map<string, string>()

  return async function deliver(source: Pool, stage: "promotion" | "restore") {
    const writer = new Pool({
      host: "127.0.0.1",
      port,
      database: "postgres",
      user: "drill_writer",
      password,
      ssl: false,
      max: 2,
      connectionTimeoutMillis: 1200,
      statement_timeout: 5000,
      query_timeout: 6500,
    })
    try {
      for (const sql of [
        "SELECT record FROM sandbox_audit_archive",
        "UPDATE sandbox_audit_archive SET record='{}' WHERE false",
        "DELETE FROM sandbox_audit_archive WHERE false",
        "TRUNCATE sandbox_audit_archive",
      ])
        await assert.rejects(writer.query(sql), { code: "42501" })
      const prior = retained.size
      const queued = await source.query<{ id: string }>(
        "SELECT id FROM cp_delivery JOIN cp_audit USING(seq)",
      )
      const replays = queued.rows.filter(({ id }) => retained.has(id)).length
      assert.equal(replays, prior)
      assert(queued.rows.length > 0)
      let delivered = 0
      for (let i = 0; i < 100; i++) {
        const count = await deliverAudit(source, writer)
        if (!count) break
        delivered += count
      }
      assert.equal(delivered, queued.rows.length)
      assert.equal((await source.query("SELECT seq FROM cp_delivery")).rowCount, 0)
      const all = await source.query<{ id: string }>("SELECT id FROM cp_audit")
      const copies = await owner.query<{ id: string; value: string }>(
        "SELECT id,record::text AS value FROM sandbox_audit_archive",
      )
      assert.equal(copies.rowCount, all.rowCount)
      const expected = new Set(all.rows.map(({ id }) => id))
      for (const { id, value } of copies.rows) {
        assert(expected.delete(id))
        if (retained.has(id)) assert.equal(retained.get(id), value)
        retained.set(id, value)
      }
      assert.equal(expected.size, 0)
      console.log(
        JSON.stringify({
          step: "audit-retention",
          stage,
          delivered,
          replays,
          retained: retained.size,
          denials: 4,
        }),
      )
    } finally {
      await writer.end()
    }
  }
}
