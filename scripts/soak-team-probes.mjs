// SPDX-License-Identifier: AGPL-3.0-only
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { nodeReceipts } from "./node-receipt.mjs"
import { targets } from "./soak-team-fixture.mjs"

// Normally four rows. Include returned offers and admissions without an offer.
const limit = 16
const timeoutSeconds = 3
const outcomes = ["succeeded", "failed", "timed_out", "canceled", "interrupted"]
const states = ["queued", "assigned", "running", "canceling", "recovery", ...outcomes]
const millis = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max
const elapsed = (from, to) => (from instanceof Date && to instanceof Date ? to - from : null)

async function localProbe(dir, worker, row) {
  if (worker === null || !row.attempt_id) return null
  const data = nodeReceipts([join(dir, `peer${worker}`, "state")])(row.attempt_id)?.data
  if (
    data?.runtime !== "dedicated" ||
    data.nodeId !== row.node_id ||
    data.projectId !== row.project_id ||
    data.runId !== row.run_id ||
    data.attemptId !== row.attempt_id ||
    typeof data.jobId !== "string" ||
    !/^job_[0-9a-f]{32}$/.test(data.jobId) ||
    (row.current_attempt && row.job_id && data.jobId !== row.job_id)
  )
    return null
  const { phase, completion } = data
  if (
    ["requesting", "authorized", "created", "launched", "returned"].includes(phase) &&
    completion === undefined
  )
    return { phase }
  if (!["cleaned", "settled", "unresolved"].includes(phase) || !completion) return null
  const { outcome, durationMs, cleanupMs, cleanupReceipt } = completion
  if (
    !outcomes.includes(outcome) ||
    !(durationMs === null || millis(durationMs, timeoutSeconds * 1000)) ||
    !millis(cleanupMs, 86400000) ||
    typeof cleanupReceipt !== "string" ||
    !/^cleanup_[0-9a-f]{32}$/.test(cleanupReceipt) ||
    (row.cleanup_receipt && row.cleanup_receipt !== cleanupReceipt)
  )
    return null
  return { phase, outcome, durationMs, cleanupMs }
}

async function collect(pool, dir, prefix) {
  const { rows } = await pool.query({
    text: `SELECT r.project_id, r.run_id, r.state, r.cleanup, r.job_id, r.started_at,
      r.reason='unknown_duration' AS unknown_duration, p.reserved>0 AS project_held,
      (dense_rank() OVER (PARTITION BY r.project_id ORDER BY r.created_at,r.run_id))::int AS probe,
      (row_number() OVER (PARTITION BY r.run_id ORDER BY a.assigned_at,a.attempt_id))::int AS attempt,
      a.attempt_id, a.node_id, a.intent_at, a.lease_until, a.closed_at, a.cleanup_receipt,
      a.attempt_id=r.attempt_id AS current_attempt, h.stale_start, h.stale_finish, h.lease_lost
    FROM sc_runs r JOIN sc_projects p USING(project_id) LEFT JOIN sc_attempts a USING(run_id)
    LEFT JOIN LATERAL (
      SELECT min(created_at) FILTER (WHERE action='stale_start') AS stale_start,
        min(created_at) FILTER (WHERE action='stale_finish') AS stale_finish,
        min(created_at) FILTER (WHERE action='lease_lost') AS lease_lost
      FROM sc_history WHERE resource_id=r.run_id AND evidence=a.attempt_id AND node_id=a.node_id
    ) h ON true
    WHERE r.timeout_seconds=$1
    ORDER BY r.created_at,r.run_id,a.assigned_at,a.attempt_id LIMIT $2`,
    values: [timeoutSeconds, limit + 1],
    query_timeout: 1500,
  })
  const workers = [0, 1, 2].map((i) => `${prefix}worker${i}`)
  const samples = []
  for (const row of rows.slice(0, limit)) {
    const worker = workers.includes(row.node_id) ? workers.indexOf(row.node_id) : null
    // started_at belongs to the run. An earlier, unconsumed offer cannot
    // inherit the acknowledgement or the three-second lease of its successor.
    const start = row.current_attempt && row.job_id ? row.started_at : null
    const lease = row.intent_at && row.lease_until
    samples.push({
      project: targets.findIndex((p) => p.projectId === row.project_id),
      probe: Number.isInteger(row.probe) ? row.probe : null,
      attempt: row.attempt_id && Number.isInteger(row.attempt) ? row.attempt : null,
      worker,
      current: row.attempt_id ? row.current_attempt === true : null,
      state: states.includes(row.state) ? row.state : null,
      cleanup: row.cleanup === true,
      unknownDuration: row.unknown_duration === true,
      projectHeld: row.project_held === true,
      intent: !!row.intent_at,
      acknowledged: !!start,
      closed: !!row.closed_at,
      leaseMs: elapsed(row.intent_at, lease),
      intentToStartMs: elapsed(row.intent_at, start),
      intentToCloseMs: elapsed(row.intent_at, row.closed_at),
      startHeadroomMs: elapsed(start, lease),
      closeHeadroomMs: elapsed(row.closed_at, lease),
      staleStartHeadroomMs: elapsed(row.stale_start, lease),
      staleFinishHeadroomMs: elapsed(row.stale_finish, lease),
      leaseLost: !!row.lease_lost,
      local: await localProbe(dir, worker, row).catch(() => null),
    })
  }
  return { truncated: rows.length > limit, samples }
}

// Diagnostic failures must never mask a failed assertion or prevent teardown.
export async function reportProbes(t, pool, dir, prefix, evidence) {
  const data = await collect(pool, dir, prefix).catch(() => ({ unavailable: true }))
  const line = JSON.stringify({ event: "timeoutProbes", timeoutSeconds, ...data })
  let writeFailed = false
  try {
    if (evidence)
      await writeFile(join(evidence, "probes.json"), `${line}\n`, { mode: 0o600, flag: "wx" })
  } catch {
    writeFailed = true
  }
  try {
    t.diagnostic(line)
    if (writeFailed) t.diagnostic("Could not save timeout probe diagnostics")
  } catch {
    // Even a closed test reporter must leave the fixture free to shut down.
  }
}
