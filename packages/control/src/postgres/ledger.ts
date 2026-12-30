// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod"
import { accumulateCosts, computeCost, type Entry, type Measurement, meters } from "../domain/cost.ts"
import { requireState } from "../domain/model.ts"
import { id, parse } from "../validation.ts"
import { type Database, hash, unique } from "./database.ts"
import { balance, changed, lockProject, type Run } from "./records.ts"

const amount = z.int().nonnegative().nullable()
const measurement = z
  .strictObject({
    entryId: id,
    resourceId: id,
    runId: id.optional(),
    attemptId: id.optional(),
    meter: z.enum(meters),
    rule: id,
    evidence: id,
    startAt: z.iso.datetime(),
    endAt: z.iso.datetime(),
    units: amount,
    micros: amount,
    disposition: z.enum(["confirmed", "unknown", "rejected"]),
    corrects: id.optional(),
  })
  .refine(
    (m) =>
      Date.parse(m.startAt) <= Date.parse(m.endAt) &&
      (!m.attemptId || m.runId) &&
      (m.disposition === "unknown" ? m.micros === null : m.micros !== null && m.units !== null),
  )

interface RawEntry {
  entry_id: string
  resource_id: string
  run_id: string | null
  attempt_id: string | null
  meter: Entry["meter"]
  rule: string
  evidence: string
  start_at: Date
  end_at: Date
  recorded_at: Date
  units: string | null
  micros: string | null
  disposition: Entry["disposition"]
  reverses: string | null
  corrects: string | null
  hold: string
  fingerprint: string
}
type RawCharge = Pick<
  RawEntry,
  "entry_id" | "meter" | "start_at" | "end_at" | "recorded_at" | "units" | "micros" | "disposition"
>
function charge(row: RawCharge) {
  return {
    entryId: row.entry_id,
    meter: row.meter,
    startAt: row.start_at.toISOString(),
    endAt: row.end_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    units: row.units === null ? null : Number(row.units),
    micros: row.micros === null ? null : Number(row.micros),
    disposition: row.disposition,
  }
}
function entry(row: RawEntry): Entry {
  return {
    ...charge(row),
    resourceId: row.resource_id,
    rule: row.rule,
    evidence: row.evidence,
    ...(row.run_id && { runId: row.run_id }),
    ...(row.attempt_id && { attemptId: row.attempt_id }),
    ...(row.reverses && { reverses: row.reverses }),
    ...(row.corrects && { corrects: row.corrects }),
  }
}

// Caller holds the project row lock. Duplicate source IDs and duplicate
// dimensions are independent checks, including when a producer changes IDs.
async function append(db: Database, project: string, m: Measurement, hold = 0) {
  const start = new Date(m.startAt),
    end = new Date(m.endAt)
  const dimension = hash([m.runId, m.attemptId, m.resourceId, m.meter, start, end, m.corrects])
  const fingerprint = hash([dimension, m.rule, m.units, m.micros, m.disposition, m.evidence])
  const existing = await db.rows<RawEntry>(
    `SELECT * FROM sc_usage WHERE project_id=$1
 AND (entry_id=$2 OR (dimension=$3 AND reverses IS NULL)
 OR entry_id=(SELECT canonical_id FROM sc_usage_duplicates WHERE project_id=$1 AND source_id=$2))`,
    [project, m.entryId, dimension],
  )
  if (existing[0]) {
    requireState(existing.length === 1 && existing[0].fingerprint === fingerprint, 409, "usage_conflict")
    requireState(!existing[0].reverses, 409, "usage_conflict")
    if (existing[0].entry_id !== m.entryId) {
      await db.client.query(
        `INSERT INTO sc_usage_duplicates(project_id,source_id,canonical_id)
      VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        [project, m.entryId, existing[0].entry_id],
      )
    }
    return entry(existing[0])
  }
  if (m.corrects) {
    const original = await db.one<RawEntry>(
      `SELECT u.* FROM sc_usage u JOIN sc_usage r
   ON u.project_id=r.project_id AND u.entry_id=r.reverses WHERE u.project_id=$1 AND u.entry_id=$2`,
      [project, m.corrects],
    )
    requireState(
      original.meter === m.meter &&
        original.resource_id === m.resourceId &&
        original.run_id === (m.runId ?? null) &&
        original.attempt_id === (m.attemptId ?? null),
      409,
      "correction_mismatch",
    )
  }
  const row = await db.one<RawEntry>(
    `INSERT INTO sc_usage(project_id,entry_id,resource_id,run_id,attempt_id,meter,rule,evidence,
 fingerprint,dimension,start_at,end_at,units,micros,disposition,hold,corrects)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
    [
      project,
      m.entryId,
      m.resourceId,
      m.runId,
      m.attemptId,
      m.meter,
      m.rule,
      m.evidence,
      fingerprint,
      dimension,
      start,
      end,
      m.units,
      m.micros,
      m.disposition,
      hold,
      m.corrects,
    ],
  )
  // Unknown duration keeps its original hold. External costs already incurred
  // are recorded even above budget, which blocks the next admission.
  await balance(db, project, 0, m.disposition === "confirmed" ? (m.micros ?? 0) : 0)
  return entry(row)
}

export async function recordUsage(db: Database, project: string, input: Measurement) {
  const m = parse(measurement, input)
  await lockProject(db, project)
  if (m.runId) {
    await db.one(dbRunSql, [project, m.runId, m.attemptId])
    requireState(
      !["run_ms", "wait_ms", "vcpu_ms", "mib_ms"].includes(m.meter) || m.corrects,
      409,
      "automatic_meter",
    )
  }
  return append(db, project, m as Measurement)
}
const dbRunSql = `SELECT FROM sc_runs r WHERE project_id=$1 AND run_id=$2
 AND ($3::text IS NULL OR EXISTS(SELECT FROM sc_attempts WHERE run_id=$2 AND attempt_id=$3))`

export async function reverseUsage(
  db: Database,
  project: string,
  originalId: string,
  entryId: string,
  evidence: string,
) {
  await lockProject(db, project)
  parse(id, entryId)
  parse(id, evidence)
  const duplicate = await db.rows(
    "SELECT FROM sc_usage_duplicates WHERE project_id=$1 AND source_id=$2",
    [project, entryId],
  )
  requireState(!duplicate.length, 409, "usage_conflict")
  const [existing] = await db.rows<RawEntry>(
    `SELECT * FROM sc_usage WHERE project_id=$1 AND (entry_id=$2 OR reverses=$3)`,
    [project, entryId, originalId],
  )
  if (existing) {
    requireState(
      existing.entry_id === entryId &&
        existing.reverses === originalId &&
        existing.evidence === evidence,
      409,
      "usage_conflict",
    )
    return entry(existing)
  }
  const original = await db.one<RawEntry>(
    `SELECT * FROM sc_usage WHERE project_id=$1 AND entry_id=$2 AND reverses IS NULL`,
    [project, originalId],
  )
  const reversal = await db.one<RawEntry>(
    `INSERT INTO sc_usage(project_id,entry_id,resource_id,run_id,attempt_id,meter,rule,evidence,
 fingerprint,dimension,start_at,end_at,units,micros,disposition,reverses)
 SELECT project_id,$3,resource_id,run_id,attempt_id,meter,rule,$4,fingerprint,dimension,start_at,end_at,units,micros,'reversal',$2
 FROM sc_usage WHERE project_id=$1 AND entry_id=$2 RETURNING *`,
    [project, originalId, entryId, evidence],
  )
  await balance(
    db,
    project,
    -Number(original.hold),
    original.disposition === "confirmed" ? -Number(original.micros) : 0,
  )
  return entry(reversal)
}

export async function settle(
  db: Database,
  r: Run,
  durationMs: number | null,
  evidence: string,
  cleanupMs?: number,
  executionStart?: Date,
) {
  const project = r.project_id
  const finish = r.finished_at
  requireState(finish, 409, "cleanup_pending")
  const base = {
    resourceId: r.run_id,
    runId: r.run_id,
    ...(r.attempt_id && { attemptId: r.attempt_id }),
    rule: "allocation-v1",
    evidence,
  }
  if (cleanupMs !== undefined)
    await append(db, project, {
      ...base,
      entryId: `cleanup_${r.run_id}`,
      meter: "cleanup_ms",
      startAt: new Date(+finish - cleanupMs).toISOString(),
      endAt: finish.toISOString(),
      units: cleanupMs,
      micros: 0,
      disposition: "confirmed",
    })
  const waitEnd = r.started_at ?? finish
  // A missing start acknowledgement cannot establish a queue duration.
  if (r.started_at || durationMs !== null)
    await append(db, project, {
      ...base,
      entryId: `wait_${r.run_id}`,
      meter: "wait_ms",
      startAt: r.created_at.toISOString(),
      endAt: waitEnd.toISOString(),
      units: Math.max(0, +waitEnd - +r.created_at),
      micros: 0,
      disposition: "confirmed",
    })
  if (durationMs === null) {
    await append(
      db,
      project,
      {
        ...base,
        entryId: `wall_${r.run_id}`,
        meter: "run_ms",
        startAt: (r.started_at ?? r.created_at).toISOString(),
        endAt: finish.toISOString(),
        units: null,
        micros: null,
        disposition: "unknown",
      },
      Number(r.reserve),
    )
    return
  }
  await balance(db, project, -Number(r.reserve), 0)
  if (!r.started_at && durationMs === 0) return
  requireState(r.started_at, 409, "start_not_confirmed")
  await measured(
    db,
    r,
    executionStart ?? r.started_at,
    durationMs,
    evidence,
    executionStart ? "execution-v2" : "allocation-v1",
    false,
  )
}

async function measured(
  db: Database,
  r: Run,
  start: Date,
  durationMs: number,
  evidence: string,
  rule: "allocation-v1" | "execution-v2",
  correcting: boolean,
) {
  const project = r.project_id
  const span = {
    resourceId: r.run_id,
    runId: r.run_id,
    ...(r.attempt_id && { attemptId: r.attempt_id }),
    rule,
    evidence,
    startAt: start.toISOString(),
    endAt: new Date(+start + durationMs).toISOString(),
    disposition: "confirmed" as const,
  }
  const cost = computeCost(
    r.rates,
    { cpus: r.cpus, memoryMB: r.memory_mb, timeoutSeconds: r.timeout_seconds },
    durationMs,
  )
  await append(db, project, {
    ...span,
    entryId: correcting ? `late_${r.run_id}` : `wall_${r.run_id}`,
    ...(correcting && { corrects: `wall_${r.run_id}` }),
    meter: "run_ms",
    units: durationMs,
    micros: 0,
  })
  await append(db, project, {
    ...span,
    entryId: `cpu_${r.run_id}`,
    meter: "vcpu_ms",
    units: durationMs * r.cpus,
    micros: cost.cpu,
  })
  await append(db, project, {
    ...span,
    entryId: `memory_${r.run_id}`,
    meter: "mib_ms",
    units: durationMs * r.memory_mb,
    micros: cost.memory,
  })
}

export interface DurationProof {
  startedAt: string
  durationMs: number
  evidence: string
}

// Both the read-only operator plan and the committing transaction price
// the same original hold. Never recompute a quote from today's policy.
export async function durationQuote(
  db: Database,
  project: string,
  runId: string,
  proof: Pick<DurationProof, "startedAt" | "durationMs">,
) {
  const r = await db.one<Run & { intent_at: Date | null }>(
    `SELECT r.*,a.intent_at FROM sc_runs r
      LEFT JOIN sc_attempts a ON a.run_id=r.run_id AND a.attempt_id=r.attempt_id
      JOIN sc_usage u ON u.project_id=r.project_id AND u.run_id=r.run_id
      AND u.attempt_id IS NOT DISTINCT FROM r.attempt_id AND u.entry_id='wall_'||r.run_id
      AND u.meter='run_ms' AND u.disposition='unknown' AND u.hold=r.reserve
      WHERE r.project_id=$1 AND r.run_id=$2 AND r.cleanup AND r.reason='unknown_duration'
      AND (r.attempt_id IS NULL OR a.closed_at IS NOT NULL)
      AND NOT EXISTS (SELECT FROM sc_usage undo WHERE undo.project_id=u.project_id AND undo.reverses=u.entry_id)`,
    [project, runId],
    409,
    "duration_already_known",
  )
  const start = new Date(parse(z.iso.datetime(), proof.startedAt))
  const ms = parse(
    z
      .int()
      .nonnegative()
      .max(r.timeout_seconds * 1000),
    proof.durationMs,
  )
  requireState(
    r.finished_at &&
      start >= r.created_at &&
      (!r.intent_at || start >= r.intent_at) &&
      (!r.started_at || start <= r.started_at) &&
      +start + ms <= +r.finished_at,
    409,
    "duration_mismatch",
  )
  const cost = computeCost(
    r.rates,
    { cpus: r.cpus, memoryMB: r.memory_mb, timeoutSeconds: r.timeout_seconds },
    ms,
  )
  return {
    releaseMicros: Number(r.reserve),
    cpuMicros: cost.cpu,
    memoryMicros: cost.memory,
    computeMicros: cost.total,
  }
}

// Only a verified, time-bounded observation may replace an unknown runtime.
// Reversal, actual allocation costs and release of the hold commit together.
export async function resolveDuration(
  db: Database,
  project: string,
  runId: string,
  proof: DurationProof,
) {
  await lockProject(db, project)
  const r = await db.one<Run>("SELECT * FROM sc_runs WHERE project_id=$1 AND run_id=$2 FOR UPDATE", [
    project,
    runId,
  ])
  const start = new Date(parse(z.iso.datetime(), proof.startedAt))
  const durationMs = parse(
    z
      .int()
      .nonnegative()
      .max(r.timeout_seconds * 1000),
    proof.durationMs,
  )
  const evidence = parse(id, proof.evidence)
  requireState(
    r.finished_at && start >= r.created_at && +start + durationMs <= +r.finished_at,
    409,
    "duration_mismatch",
  )
  const [previous] = await db.rows<RawEntry>(
    "SELECT * FROM sc_usage WHERE project_id=$1 AND entry_id=$2",
    [project, `late_${runId}`],
  )
  if (previous) {
    requireState(
      +previous.start_at === +start &&
        Number(previous.units) === durationMs &&
        previous.evidence === evidence,
      409,
      "usage_conflict",
    )
    return entry(previous)
  }
  await durationQuote(db, project, runId, proof)
  await reverseUsage(db, project, `wall_${runId}`, `resolved_${runId}`, evidence)
  if (!r.started_at) {
    await append(db, project, {
      resourceId: runId,
      runId,
      ...(r.attempt_id && { attemptId: r.attempt_id }),
      rule: "allocation-v1",
      entryId: `wait_${runId}`,
      meter: "wait_ms",
      startAt: r.created_at.toISOString(),
      endAt: start.toISOString(),
      units: +start - +r.created_at,
      micros: 0,
      disposition: "confirmed",
      evidence,
    })
  }
  await measured(db, r, start, durationMs, evidence, "execution-v2", true)
  const next = await db.one<Run>(
    `UPDATE sc_runs SET reason=NULL,revision=revision+1 WHERE run_id=$1 RETURNING *`,
    [runId],
  )
  await changed(db, next)
  return entry(
    await db.one<RawEntry>("SELECT * FROM sc_usage WHERE project_id=$1 AND entry_id=$2", [
      project,
      `late_${runId}`,
    ]),
  )
}

function range(project: string, from: string, to: string) {
  const begin = new Date(parse(z.iso.datetime(), from)),
    end = new Date(parse(z.iso.datetime(), to))
  requireState(begin < end && +end - +begin <= 366 * 86400000, 400, "invalid_window")
  return [project, begin, end] as const
}

// Include an instantaneous posting at the left boundary. Intervals ending
// there belong entirely to the preceding window.
const overlaps = "project_id=$1 AND start_at<$3 AND (end_at>$2 OR start_at=end_at AND start_at=$2)"
const ordered = "ORDER BY recorded_at,entry_id"

export async function ledger(db: Database, project: string, from: string, to: string) {
  const rows = await db.rows<RawEntry>(`SELECT * FROM sc_usage WHERE ${overlaps} ${ordered}`, [
    ...range(project, from, to),
  ])
  return rows.map(entry)
}

export async function ledgerPage(
  db: Database,
  project: string,
  from: string,
  to: string,
  limit: number,
  cursor?: string,
) {
  requireState(Number.isInteger(limit) && limit >= 1 && limit <= 200, 400, "invalid_limit")
  const args = [...range(project, from, to), limit + 1]
  // Keep the complete timestamp in PostgreSQL. Round-tripping through Date
  // would lose microseconds and could replay or skip a row. A missing anchor
  // yields zero rows. A valid final anchor yields one empty lateral row.
  const rows =
    cursor === undefined
      ? await db.rows<RawEntry>(`SELECT * FROM sc_usage WHERE ${overlaps} ${ordered} LIMIT $4`, args)
      : await db.rows<RawEntry>(
          `SELECT batch.* FROM (
          SELECT recorded_at,entry_id FROM sc_usage WHERE ${overlaps} AND entry_id=$5
        ) anchor LEFT JOIN LATERAL (
          SELECT * FROM sc_usage u WHERE ${overlaps}
          AND (u.recorded_at,u.entry_id)>(anchor.recorded_at,anchor.entry_id)
          ${ordered} LIMIT $4
        ) batch ON true ORDER BY batch.recorded_at,batch.entry_id`,
          [...args, parse(id, cursor)],
        )
  requireState(cursor === undefined || rows.length > 0, 410, "cursor_expired")
  const items = rows[0]?.entry_id ? rows.slice(0, limit).map(entry) : []
  const last = items[limit - 1]
  return rows.length > limit && last ? { items, nextCursor: last.entryId } : { items }
}

export async function ledgerRevision(
  db: Database,
  project: string,
  from: string,
  to: string,
  scope: string,
) {
  // Balance advances on every posting and on release of a run reservation.
  // Include stream identity so a newly provisioned project cannot reuse a tag.
  const [version] = await db.rows<{ salt: string; revision: string }>(
    "SELECT salt,revision FROM sc_projects JOIN sc_streams USING(project_id) WHERE project_id=$1",
    [project],
  )
  return hash(["usage-v1", project, from, to, scope, version?.salt, version?.revision])
}

async function successes(db: Database, project: string, from: string, to: string) {
  const { count } = await db.one<{ count: number }>(
    `SELECT count(*)::int AS count FROM sc_runs
 WHERE project_id=$1 AND state='succeeded' AND cleanup AND finished_at>=$2 AND finished_at<$3`,
    [project, from, to],
  )
  return count
}

// Run inside a single read-only REPEATABLE READ transaction. The comparison
// tool accepts at most 50,000 deliveries. Never emit a truncated inventory.
export async function settlement(
  db: Database,
  project: string,
  from: string,
  split: string,
  to: string,
) {
  const args = range(project, from, to)
  const middle = new Date(parse(z.iso.datetime(), split))
  requireState(args[1] < middle && middle < args[2], 400, "invalid_window")
  const max = 50000
  const entries: Entry[] = []
  // Scan the ordered snapshot once. Repeated UI pagination can rescan and
  // sort an entire busy window for every 200-row page. Never truncate it.
  const cursor = unique("settlement")
  await db.client.query(
    `DECLARE ${cursor} NO SCROLL CURSOR FOR
       SELECT * FROM sc_usage WHERE ${overlaps} ${ordered} LIMIT $4`,
    [...args, max + 1],
  )
  for (;;) {
    const batch = await db.rows<RawEntry>(`FETCH FORWARD 512 FROM ${cursor}`)
    entries.push(...batch.map(entry))
    if (batch.length < 512) break
  }
  await db.client.query(`CLOSE ${cursor}`)
  requireState(entries.length <= max, 413, "ledger_export_too_large")

  const canonical = new Map(entries.map((e) => [e.entryId, e]))
  const reversed = new Set(entries.map((e) => e.reverses))
  for (const e of entries) {
    if (e.corrects)
      requireState(canonical.has(e.corrects) && reversed.has(e.corrects), 409, "incomplete_ledger")
    if (e.reverses) requireState(canonical.has(e.reverses), 409, "incomplete_ledger")
  }
  // The alias table retains the first observation for each alternate source
  // ID. Reconstruct the original delivery without exposing internal columns.
  const duplicates = await db.rows<{ source_id: string; canonical_id: string; recorded_at: Date }>(
    `SELECT d.source_id,d.canonical_id,d.recorded_at
       FROM sc_usage_duplicates d JOIN sc_usage u USING(project_id)
       WHERE d.canonical_id=u.entry_id AND ${overlaps}
       ORDER BY d.recorded_at,d.source_id LIMIT $4`,
    [...args, max - entries.length + 1],
  )
  requireState(entries.length + duplicates.length <= max, 413, "ledger_export_too_large")
  for (const d of duplicates) {
    const e = canonical.get(d.canonical_id)
    const recordedAt = d.recorded_at.toISOString()
    requireState(e && recordedAt >= e.recordedAt, 409, "incomplete_ledger")
    entries.push({ ...e, entryId: d.source_id, recordedAt })
  }
  const windows = [
    { from, to: split, successes: await successes(db, project, from, split) },
    { from: split, to, successes: await successes(db, project, split, to) },
  ]
  return { windows, entries }
}

export async function costs(db: Database, project: string, from: string, to: string) {
  const args = range(project, from, to)
  const totals = accumulateCosts(from, to, await successes(db, project, from, to))
  // Keep posting metadata on the server. Only the public lists of IDs grow
  // with the reporting window. A reversal may be in a later fetch batch.
  const cursor = unique("cost")
  await db.client.query(
    `DECLARE ${cursor} NO SCROLL CURSOR FOR
       SELECT entry_id,meter,start_at,end_at,recorded_at,units,micros,disposition,
         EXISTS(SELECT 1 FROM sc_usage r WHERE r.project_id=u.project_id AND r.reverses=u.entry_id) AS reversed
       FROM sc_usage u WHERE ${overlaps} ${ordered}`,
    [...args],
  )
  for (;;) {
    const batch = await db.rows<RawCharge & { reversed: boolean }>(`FETCH FORWARD 512 FROM ${cursor}`)
    for (const row of batch) totals.add(charge(row), row.reversed)
    if (batch.length < 512) break
  }
  await db.client.query(`CLOSE ${cursor}`)
  return totals.finish()
}

type Alternate = { entryId: string; canonicalId: string; recordedAt: string }
export interface SettlementSink {
  header(readAt: string, windows: { from: string; to: string; successes: number }[]): Promise<void>
  batch(rows: readonly (Entry | Alternate)[]): Promise<void>
}

// Keep a missing canonical row visible so a broken delivery cannot disappear
// from a capture. A valid alternate inherits its canonical observation window.
const alternates = `FROM sc_usage_duplicates d LEFT JOIN (
    SELECT project_id,entry_id AS canonical_id,start_at,end_at,recorded_at,disposition FROM sc_usage
  ) u USING(project_id,canonical_id)
  WHERE project_id=$1 AND (u.recorded_at IS NULL OR (${overlaps}))`

// Validate links at database timestamp precision. Each selected reversal is
// itself checked against its original, including when it reverses a correction.
// Fetch at most one character past the ID limit for unindexed text. An
// overlong value still fails validation without loading an unbounded column.
const postings = `SELECT entry_id,left(resource_id,129) AS resource_id,run_id,attempt_id,
    left(meter,129) AS meter,left(rule,129) AS rule,left(evidence,129) AS evidence,
    start_at,end_at,recorded_at,units,micros,disposition,reverses,corrects,
    recorded_at<=transaction_timestamp() AND end_at<=transaction_timestamp() AND
    CASE
      WHEN disposition='reversal' THEN corrects IS NULL AND EXISTS (
        SELECT FROM sc_usage o WHERE ${overlaps} AND o.entry_id=u.reverses
          AND o.disposition<>'reversal' AND o.recorded_at<=u.recorded_at
          AND (o.resource_id,o.run_id,o.attempt_id,o.meter,o.rule,o.start_at,o.end_at,o.units,o.micros)
          IS NOT DISTINCT FROM
              (u.resource_id,u.run_id,u.attempt_id,u.meter,u.rule,u.start_at,u.end_at,u.units,u.micros))
      WHEN reverses IS NOT NULL THEN false
      WHEN corrects IS NOT NULL THEN EXISTS (
        SELECT FROM sc_usage r WHERE ${overlaps} AND r.reverses=u.corrects
          AND r.disposition='reversal' AND r.recorded_at<=u.recorded_at
          AND (r.resource_id,r.run_id,r.attempt_id,r.meter)
          IS NOT DISTINCT FROM (u.resource_id,u.run_id,u.attempt_id,u.meter))
      ELSE true
    END AS valid
  FROM sc_usage u WHERE ${overlaps} ${ordered}`

type RawAlternate = { source_id: string; canonical_id: string; recorded_at: Date; valid: boolean }

// The caller authorizes the project in this snapshot and publishes only after
// commit. Await each write before fetching another batch, including aliases.
export async function streamSettlement(
  db: Database,
  project: string,
  from: string,
  split: string,
  to: string,
  sink: SettlementSink,
) {
  const window = range(project, from, to)
  const args = [...window]
  const middle = new Date(parse(z.iso.datetime(), split))
  requireState(window[1] < middle && middle < window[2], 400, "invalid_window")
  const { now, first, second, valid } = await db.one<{
    now: Date
    first: number
    second: number
    valid: boolean
  }>(
    `SELECT transaction_timestamp() AS now,
       count(*) FILTER (WHERE finished_at<$4)::int AS first,
       count(*) FILTER (WHERE finished_at>=$4)::int AS second,
       current_setting('transaction_read_only')='on'
       AND current_setting('transaction_isolation')='repeatable read'
       AND count(*) FILTER (WHERE finished_at>transaction_timestamp())=0 AS valid
     FROM sc_runs WHERE project_id=$1 AND state='succeeded' AND cleanup
       AND finished_at>=$2 AND finished_at<$3`,
    [...args, middle],
  )
  requireState(valid, 409, "invalid_snapshot")

  // Stop an oversized inventory before writing the first batch.
  const max = 2_000_000
  const { total } = await db.one<{ total: number }>(
    `SELECT count(*)::int AS total FROM (
       SELECT 1 FROM sc_usage WHERE ${overlaps}
       UNION ALL SELECT 1 ${alternates} LIMIT $4
     ) deliveries`,
    [...args, max + 1],
  )
  requireState(total <= max, 413, "ledger_export_too_large")
  await sink.header(now.toISOString(), [
    { from, to: split, successes: first },
    { from: split, to, successes: second },
  ])

  async function scan<T extends object>(sql: string, convert: (row: T) => Entry | Alternate) {
    const cursor = unique("ledger")
    await db.client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`, args)
    let count = 0
    try {
      for (;;) {
        const rows = await db.rows<T>(`FETCH FORWARD 512 FROM ${cursor}`)
        if (rows.length) await sink.batch(rows.map(convert))
        count += rows.length
        if (rows.length < 512) return count
      }
    } finally {
      await db.client.query(`CLOSE ${cursor}`)
    }
  }

  let corrections = 0
  const sources = await scan<RawEntry & { valid: boolean }>(postings, (row) => {
    const ids = [
      row.entry_id,
      row.resource_id,
      row.rule,
      row.evidence,
      row.run_id,
      row.attempt_id,
      row.reverses,
      row.corrects,
    ]
    const e = entry(row)
    requireState(
      row.valid &&
        ids.every((key) => key === null || id.safeParse(key).success) &&
        meters.includes(e.meter) &&
        (!e.attemptId || e.runId) &&
        amount.safeParse(e.units).success &&
        amount.safeParse(e.micros).success &&
        (e.disposition === "reversal" ||
          (e.disposition === "unknown" ? e.micros === null : e.units !== null && e.micros !== null)),
      409,
      "incomplete_ledger",
    )
    if (e.corrects) corrections++
    return e
  })
  if (corrections) {
    // Equal timestamps can hide a cycle. UNIQUE(project_id,corrects) makes
    // chains disjoint. Walking from their ends misses exactly the cycles.
    const { reached } = await db.one<{ reached: number }>(
      `WITH RECURSIVE chain(target) AS (
         SELECT u.corrects FROM sc_usage u WHERE ${overlaps} AND u.corrects IS NOT NULL
           AND NOT EXISTS (SELECT FROM sc_usage c WHERE ${overlaps} AND c.corrects=u.entry_id)
         UNION ALL
         SELECT p.corrects FROM chain JOIN sc_usage p ON p.entry_id=chain.target
           WHERE ${overlaps} AND p.corrects IS NOT NULL
       ) SELECT count(*)::int AS reached FROM chain`,
      args,
    )
    requireState(reached === corrections, 409, "incomplete_ledger")
  }
  // Each table has a project-scoped primary key. Check the two namespaces
  // against one another without retaining either set of IDs in the client.
  const duplicates = await scan<RawAlternate>(
    `SELECT d.source_id,d.canonical_id,d.recorded_at,
       u.disposition<>'reversal' AND d.recorded_at BETWEEN u.recorded_at AND transaction_timestamp()
       AND NOT EXISTS (SELECT FROM sc_usage c WHERE c.project_id=$1 AND c.entry_id=d.source_id) AS valid
     ${alternates} ORDER BY d.recorded_at,d.source_id`,
    (row) => {
      requireState(row.valid && id.safeParse(row.source_id).success, 409, "incomplete_ledger")
      return {
        entryId: row.source_id,
        canonicalId: row.canonical_id,
        recordedAt: row.recorded_at.toISOString(),
      }
    },
  )
  requireState(sources + duplicates === total, 409, "incomplete_ledger")
  return { sources, duplicates }
}
