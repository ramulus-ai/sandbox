// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const cli = fileURLToPath(new URL("./audit-team-usage.mjs", import.meta.url))
const deploymentId = "team-rehearsal"

export async function verifyTeamUsage(pool, projects, log, rows, receipts = []) {
  const { transaction } = await import("../apps/control-plane/src/index.ts")
  const { publishLedger } = await import("../apps/control-plane/src/ledger-stream.ts")
  const { SchedulerTx } = await import("../packages/control/src/index.ts")
  assert.equal(projects.length, 2)
  // Use the database clock carried by the results. Include the last finish
  // in the half-open range even when PostgreSQL recorded sub-millisecond time.
  const cleaned = rows.filter((r) => r.event === "result" && r.cleanup === true)
  const start = Math.min(...cleaned.map((r) => Date.parse(r.createdAt)))
  const end = Math.max(...cleaned.map((r) => Date.parse(r.finishedAt)))
  assert.ok(start < end)
  const from = new Date(start - 1).toISOString()
  const split = new Date((start + end) / 2).toISOString()
  const to = new Date(end + 1).toISOString()
  const summaries = []
  for (const [projectIndex, { organizationId, projectId, image, capacity }] of projects.entries()) {
    const scope = { organizationId, projectId, poolId: projectId }
    const admitted = rows.filter((r) => r.project === projectIndex && r.event === "accepted").length
    const results = cleaned.filter((r) => r.project === projectIndex)
    assert.equal(results.length, admitted)
    const successes = results.filter((r) => r.state === "succeeded")
    assert.ok(successes.length > 0)
    const first = successes.filter((r) => r.finishedAt < split).length
    const dir = await mkdtemp(join(dirname(log), "usage-"))
    try {
      const ledger = join(dir, "ledger.ndjson")
      const target = join(dir, "target.json")
      const { sources, sha256 } = await publishLedger(ledger, (write) =>
        transaction(
          pool,
          (db) =>
            new SchedulerTx(db).streamSettlement(projectId, from, split, to, {
              header: (readAt, windows) => {
                assert.ok(readAt > to)
                assert.deepEqual(windows, [
                  { from, to: split, successes: first },
                  { from: split, to, successes: successes.length - first },
                ])
                return write([{ format: "sandbox.ledger.v2", deploymentId, ...scope, readAt, windows }])
              },
              batch: write,
            }),
          true,
        ),
      )
      assert.ok(sources > 0)
      await writeFile(
        target,
        JSON.stringify({
          ...scope,
          deploymentId,
          image,
          isolation: "dedicated",
          capacity,
          cpuSecondMicros: 1,
          gibSecondMicros: 1,
          from,
          split,
          to,
        }),
        { mode: 0o600, flag: "wx" },
      )
      let report
      try {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            cli,
            "--rehearsal",
            "--samples",
            log,
            "--ledger",
            ledger,
            "--target",
            target,
            ...receipts.flatMap((path) => ["--receipts", path]),
          ],
          { env: { PATH: process.env.PATH, TMPDIR: dir }, timeout: 10000 },
        )
        report = JSON.parse(stdout)
      } catch (error) {
        // Child errors can include private paths, stderr and the full report.
        const reason = error instanceof SyntaxError ? "invalid JSON" : `exit ${error.code ?? "unknown"}`
        const stage = error.stdout?.match(/"blockedAt":"([a-z_]{1,32})"/)?.[1] ?? "unavailable"
        assert.fail(`Usage audit failed for project ${projectIndex} (${reason}, ${stage})`)
      }
      // Check against the settled project balance and source receipt times.
      // Both fixtures use isolated, empty projects and no external expenses.
      const {
        rows: [totals],
      } = await pool.query(
        `SELECT p.spent,p.reserved,
         sum((a.completion->>'durationMs')::bigint) AS running,
         sum((a.completion->>'cleanupMs')::bigint) AS cleaning,
         count(a.completion->>'executionStartedAt') AS observed, count(a.cleanup_receipt) AS receipts,
         count(*) FILTER (WHERE a.completion ? 'executionStartedAt' AND
           (u.start_at IS DISTINCT FROM (a.completion->>'executionStartedAt')::timestamptz
            OR u.units IS DISTINCT FROM (a.completion->>'durationMs')::bigint
            OR u.rule IS DISTINCT FROM 'execution-v2')) AS mismatches
         FROM sc_projects p JOIN sc_runs r USING(project_id)
         LEFT JOIN sc_attempts a USING(run_id,attempt_id)
         LEFT JOIN sc_usage u ON u.project_id=p.project_id AND u.run_id=r.run_id
           AND u.attempt_id=r.attempt_id AND u.meter='run_ms'
         WHERE p.project_id=$1 GROUP BY p.spent,p.reserved`,
        [projectId],
      )
      assert.equal(Number(totals.reserved), 0)
      assert.equal(Number(totals.mismatches), 0)
      assert.equal(
        report.targetSha256,
        createHash("sha256")
          .update(await readFile(target))
          .digest("hex"),
      )
      const [left, right] = report.windows
      assert.equal(left.cleanSuccesses, first)
      assert.equal(right.cleanSuccesses, successes.length - first)
      assert.equal(left.units.run_ms + right.units.run_ms, Number(totals.running))
      assert.equal(left.units.cleanup_ms + right.units.cleanup_ms, Number(totals.cleaning))
      const expected = {
        ok: true,
        productionVerified: false,
        billingAuthorized: false,
        hostingEnabled: false,
        rehearsal: true,
        observedStarts: Number(totals.observed),
        verifiedReceipts: receipts.length ? Number(totals.receipts) : 0,
        projectIndex,
        admitted,
        cleanSuccesses: successes.length,
        dispatched: results.filter((r) => r.nodeHash).length,
        computeMicros: Number(totals.spent),
        samplesSha256: createHash("sha256")
          .update(await readFile(log))
          .digest("hex"),
        ledgerSha256: sha256,
        sources,
      }
      const summary = {}
      for (const [key, value] of Object.entries(expected)) {
        assert.ok(report?.[key] === value, `Unexpected ${key} for project ${projectIndex}`)
        summary[key] = report[key]
      }
      for (const w of report.windows) {
        assert.equal(w.computeMicros, w.cpuMicros + w.memoryMicros)
        assert.equal(w.units.vcpu_ms, w.units.run_ms)
        assert.equal(w.units.mib_ms, w.units.run_ms * 32)
      }
      if (receipts.length) assert.match(report.receiptsSha256, /^[a-f0-9]{64}$/)
      summaries.push({
        ...summary,
        receiptsSha256: report.receiptsSha256,
        targetSha256: report.targetSha256,
        windows: report.windows,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  return summaries
}
