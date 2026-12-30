// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in only. See deploy/team-recovery.md for scope and limits.
import assert from "node:assert/strict"
import { access, constants, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { installScheduler } from "@sandbox/control"
import { migrate } from "../src/index.ts"
import { auditDrill } from "./recovery-audit.ts"
import { identities } from "./recovery-node.ts"
import { clusters } from "./recovery-postgres.ts"
import { recover, seed } from "./recovery-scenario.ts"

type Clusters = Awaited<ReturnType<typeof clusters>>
async function cleanup(db: Clusters | undefined, root: string) {
  try {
    await db?.close()
  } finally {
    if (db?.hasChildren()) console.error("Check the failed rehearsal directory before removing it", root)
    else await rm(root, { recursive: true })
  }
}

async function main() {
  const [output, bin] = process.argv.slice(2)
  if (!output || !bin || !isAbsolute(output) || !isAbsolute(bin) || process.argv.length !== 4) {
    throw new Error("Usage: node test/rehearse-recovery.ts /absolute/scratch /absolute/postgres/bin")
  }
  for (const name of ["initdb", "postgres"]) await access(join(bin, name), constants.X_OK)
  process.umask(0o077)
  // Do not let pg defaults inherit service files, target hosts or login options.
  for (const key of Object.keys(process.env)) if (key.startsWith("PG")) delete process.env[key]
  const root = await mkdtemp(join(await realpath(output), "sandbox-recovery-"))
  const signal = new AbortController()
  const interrupt = () => signal.abort()
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  let db: Clusters | undefined
  try {
    const tls = await identities(root)
    db = await clusters(root, bin)
    signal.signal.throwIfAborted()
    const deliver = await auditDrill(await db.start("audit"))
    const primary = await db.start("primary")
    const standby = await db.start("standby", primary)
    await db.streaming(primary, standby)
    const { rows } = await primary.pool.query(
      "SELECT current_setting('server_version') AS version, current_setting('synchronous_commit') AS sync",
    )
    assert.equal(rows[0].sync, "remote_apply")
    console.log(JSON.stringify({ step: "streaming", ...rows[0] }))
    await assert.rejects(standby.pool.query("CREATE TABLE standby_write(id int)"), { code: "25006" })
    await migrate(primary.pool, installScheduler)
    // Put the schema and application writes in different WAL segments. The
    // standby can obtain the latter only through the streaming connection.
    await db.archiveSchema(primary)
    const state = await seed(primary.pool, tls)
    const before = await standby.pool.query("SELECT state FROM sc_runs ORDER BY state")
    assert.deepEqual(before.rows, [{ state: "queued" }, { state: "running" }])
    signal.signal.throwIfAborted()
    const failoverStart = performance.now()
    await db.failover(primary, standby)
    await recover(standby.pool, tls, state, "promotion")
    const failoverThroughReconcileMs = Math.ceil(performance.now() - failoverStart)
    const point = await db.archivePoint(standby)
    // The restore point precedes acknowledgement. Recovery must therefore
    // redeliver the retained events into the still-running archive.
    await deliver(standby.pool, "promotion")
    await standby.stop()
    signal.signal.throwIfAborted()
    const start = performance.now()
    const restored = await db.start("restored")
    const result = await restored.pool.query(
      `SELECT pg_last_wal_replay_lsn() AS replay,
      pg_last_wal_replay_lsn() >= $1::pg_lsn AS reached,
      pg_walfile_name(pg_current_wal_lsn()) AS file,to_regclass('after_restore_point') AS later`,
      [point],
    )
    const { replay, reached, file, later } = result.rows[0]
    assert.equal(reached, true)
    assert.equal(file.slice(0, 8), "00000003")
    assert.equal(later, null)
    assert.match(
      await readFile(join(root, "restored.log"), "utf8"),
      /recovery stopping at restore point "reconciled"/,
    )
    console.log(
      JSON.stringify({
        step: "archive-replay",
        replay,
        timeline: 3,
        laterWriteExcluded: true,
        restoreToReadyMs: Math.ceil(performance.now() - start),
      }),
    )
    await recover(restored.pool, tls, state, "restore")
    console.log(
      JSON.stringify({
        step: "timings",
        failoverThroughReconcileMs,
        restoreThroughChecksMs: Math.ceil(performance.now() - start),
      }),
    )
    await deliver(restored.pool, "restore")
    signal.signal.throwIfAborted()
  } finally {
    await cleanup(db, root)
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
  }
  console.log(JSON.stringify({ step: "complete", cleanup: true }))
}

await main()
