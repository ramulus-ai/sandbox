// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { parseArgs } from "node:util"
import { readSummary } from "./audit-soak.mjs"
import { auditTeam } from "./audit-team.mjs"
import { withScratchDatabase } from "./ledger-index.mjs"
import { fields, id, instant, integer, replayLedger } from "./ledger-stream.mjs"
import { nodeReceipts } from "./node-receipt.mjs"

const control = createRequire(new URL("../packages/control/package.json", import.meta.url))
const { computeCost, meters, portion, safe } = control("@sandbox/control")
const allocations = new Set(["wait_ms", "run_ms", "vcpu_ms", "mib_ms", "cleanup_ms"])
const digest = (value) => createHash("sha256").update(value).digest("hex")
const plus = (a, b) => safe(BigInt(a) + BigInt(b))
const limits = { productionVerified: false, billingAuthorized: false, hostingEnabled: false }
class Mismatch extends Error {}
function requireMatch(ok, reason) {
  if (!ok) throw new Mismatch(reason)
}

// The custodian provides the deployment and fixed admission rates separately.
// No account credentials, database addresses or invoice data enter this file.
function scope(t) {
  const keys = ["deploymentId", "organizationId", "projectId", "poolId"]
  fields(t, "target", [
    ...keys,
    "image",
    "isolation",
    "capacity",
    "cpuSecondMicros",
    "gibSecondMicros",
    "from",
    "split",
    "to",
  ])
  for (const key of keys) id(t[key], key)
  requireMatch(
    typeof t.image === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(t.image) &&
      ["hardware", "dedicated"].includes(t.isolation),
    "profile",
  )
  integer(t.capacity, "capacity", 1, 128)
  integer(t.cpuSecondMicros, "cpuSecondMicros")
  integer(t.gibSecondMicros, "gibSecondMicros")
  const from = instant(t.from, "from"),
    split = instant(t.split, "split"),
    to = instant(t.to, "to")
  requireMatch(from < split && split < to && to - from <= 366 * 86400000, "window")
  return [
    { from: t.from, to: t.split },
    { from: t.split, to: t.to },
  ]
}

function samples(db, file, target, mode) {
  db.exec(`
    CREATE TABLE runs (hash TEXT PRIMARY KEY, created TEXT,
      started TEXT, finished TEXT, kind TEXT, state TEXT, node TEXT) WITHOUT ROWID;
    CREATE TABLE charges (hash TEXT, meter TEXT, attempt TEXT, rule TEXT, evidence TEXT, start TEXT, end TEXT,
      units INTEGER, micros INTEGER, PRIMARY KEY (hash, meter)) WITHOUT ROWID;
  `)
  const record = db.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?)")
  let projectIndex,
    rejected = 0,
    admitted = 0
  let problem
  const audit = auditTeam(file, mode, {
    ready(projects) {
      projectIndex = projects.findIndex(
        (p) =>
          p.projectHash === digest(target.projectId) &&
          p.organizationHash === digest(target.organizationId) &&
          p.image === target.image &&
          p.capacity === target.capacity &&
          p.isolation === target.isolation,
      )
      if (projectIndex < 0) problem = "project"
    },
    result(r, runHash) {
      if (problem || r.project !== projectIndex) return
      if (!runHash) {
        rejected++
        return
      }
      problem = "sample_time"
      const created = instant(r.createdAt, "createdAt"),
        finished = instant(r.finishedAt, "finishedAt")
      if (created > finished || r.createdAt < target.from || r.finishedAt >= target.to) return
      if (r.nodeHash) {
        const started = instant(r.startedAt, "startedAt")
        if (
          started < created ||
          started > finished ||
          started - created !== r.queueMs ||
          finished - started !== r.executionMs
        )
          return
      } else if (r.startedAt !== undefined || r.state === "succeeded") return
      record.run(
        runHash,
        r.createdAt,
        r.startedAt ?? null,
        r.finishedAt,
        r.kind,
        r.state,
        r.nodeHash ?? null,
      )
      admitted++
      problem = undefined
    },
  })
  requireMatch(!problem, problem)
  requireMatch(audit.ok && admitted > 0, "journal")
  return { projectIndex, admitted, rejected, samplesSha256: audit.sha256, rehearsal: audit.rehearsal }
}

function postings(db, file, target, windows) {
  const find = db.prepare("SELECT 1 FROM runs WHERE hash = ?")
  const insert = db.prepare("INSERT INTO charges VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
  let excluded = 0,
    reversals = 0,
    rejectedEntries = 0
  const data = replayLedger(file, { ...target, windows }, meters, (e, status) => {
    requireMatch(!status.unresolved, "unknown_duration")
    if (e.runId) requireMatch(find.get(digest(e.runId)), "extra_run")
    if (e.disposition === "reversal") {
      reversals++
      return
    }
    if (status.reversed) return
    if (e.disposition === "rejected") {
      rejectedEntries++
      return
    }
    if (!allocations.has(e.meter)) {
      excluded++
      return
    }
    requireMatch(
      e.runId &&
        e.runId === e.resourceId &&
        e.disposition === "confirmed" &&
        (e.rule === "allocation-v1" ||
          (e.rule === "execution-v2" && e.meter !== "wait_ms" && e.meter !== "cleanup_ms")),
      "allocation_scope",
    )
    requireMatch(
      insert.run(
        digest(e.runId),
        e.meter,
        e.attemptId ?? null,
        e.rule,
        e.evidence,
        e.startAt,
        e.endAt,
        e.units,
        e.micros,
      ).changes === 1,
      "duplicate_meter",
    )
  })
  requireMatch(data.header.readAt >= target.to, "incomplete_period")
  return {
    ledgerSha256: data.ledger.sha256,
    sources: data.sources,
    duplicates: data.duplicates,
    excluded,
    reversals,
    rejectedEntries,
    successes: data.header.windows.map((w) => w.successes),
  }
}

function reconcile(run, entries, target) {
  const byMeter = Object.fromEntries(entries.map((e) => [e.meter, e]))
  const { wait_ms: wait, run_ms: wall, cleanup_ms: cleanup, vcpu_ms: cpu, mib_ms: memory } = byMeter
  const startOrEnd = run.started ?? run.finished
  requireMatch(
    wait &&
      wait.start === run.created &&
      wait.end === startOrEnd &&
      wait.units === Date.parse(startOrEnd) - Date.parse(run.created) &&
      wait.micros === 0,
    "wait",
  )
  requireMatch(
    entries.every((e) => e.attempt === wait.attempt),
    "attempt",
  )
  if (!run.started) requireMatch(Boolean(cleanup) === Boolean(wait.attempt), "cleanup")
  if (cleanup)
    requireMatch(
      cleanup.end === run.finished &&
        cleanup.start >= run.created &&
        cleanup.units === Date.parse(run.finished) - Date.parse(cleanup.start) &&
        cleanup.micros === 0,
      "cleanup",
    )
  // Queued cancellation can settle without a worker. A cancellation between
  // authorization and start can also have cleanup, but neither incurs CPU.
  if (!run.started) {
    requireMatch(!wall && !cpu && !memory, "unstarted_compute")
    return
  }
  requireMatch(wait.attempt && wall && cpu && memory && cleanup, "missing_meter")
  const duration = Date.parse(wall.end) - Date.parse(wall.start)
  requireMatch(
    (wall.rule === "execution-v2"
      ? wall.start >= run.created && wall.start <= run.started
      : wall.start === run.started) &&
      wall.end <= run.finished &&
      wall.units === duration &&
      wall.micros === 0 &&
      duration <= (run.kind === "timeout" ? 3000 : 12000),
    "runtime",
  )
  // The fixed team caller requests exactly one CPU and 32 MiB. Worker time
  // is measured separately from time spent waiting for the completion RPC.
  const cost = computeCost(target, { cpus: 1, memoryMB: 32 }, duration)
  for (const [e, units, micros] of [
    [cpu, duration, cost.cpu],
    [memory, duration * 32, cost.memory],
  ]) {
    requireMatch(
      e.rule === wall.rule &&
        e.start === wall.start &&
        e.end === wall.end &&
        e.units === units &&
        e.micros === micros,
      "allocation",
    )
  }
}

// Match against the worker's independent, settled journal. Repricing all
// three meters consistently must not hide a changed duration or start.
function verifyReceipt(run, entries, target, lookup) {
  const {
    wait_ms: wait,
    run_ms: wall,
    cleanup_ms: cleanup,
  } = Object.fromEntries(entries.map((e) => [e.meter, e]))
  if (!wait.attempt) return
  requireMatch(wait.attempt && cleanup, "receipt")
  let receipt
  try {
    receipt = lookup(wait.attempt)
  } catch {
    throw new Mismatch("receipt")
  }
  const job = receipt?.data
  const c = job?.completion
  requireMatch(
    job?.phase === "settled" &&
      job.runtime === target.isolation &&
      job.projectId === target.projectId &&
      typeof job.runId === "string" &&
      digest(job.runId) === run.hash &&
      typeof job.nodeId === "string" &&
      (!run.node || digest(job.nodeId) === run.node) &&
      c?.outcome === run.state &&
      c.cleanupMs === cleanup.units &&
      entries.every((e) => e.evidence === c.cleanupReceipt) &&
      (target.isolation === "hardware"
        ? typeof c.destructionReceipt === "string" && c.destructionReceipt.length > 0
        : c.destructionReceipt === undefined),
    "receipt",
  )
  requireMatch(
    wall
      ? wall.rule === "execution-v2" &&
          c.executionStartedAt === wall.start &&
          c.durationMs === wall.units
      : c.durationMs === 0 && c.executionStartedAt === undefined,
    "receipt_clock",
  )
  return receipt.sha256
}

function summarize(db, target, windows, successes, rehearsal, lookup) {
  const reports = windows.map((w) => ({
    ...w,
    cleanSuccesses: 0,
    computeMicros: 0,
    cpuMicros: 0,
    memoryMicros: 0,
    unsuccessfulComputeMicros: 0,
    units: Object.fromEntries([...allocations].map((k) => [k, 0])),
  }))
  const bounds = windows.map((w) => [Date.parse(w.from), Date.parse(w.to)])
  const charges = db.prepare("SELECT * FROM charges WHERE hash = ?")
  const evidence = createHash("sha256")
  let verifiedReceipts = 0,
    dispatched = 0,
    observedStarts = 0,
    cleanupMeasurements = 0
  for (const run of db.prepare("SELECT * FROM runs ORDER BY hash").iterate()) {
    const entries = charges.all(run.hash)
    reconcile(run, entries, target)
    if (lookup) {
      const sha = verifyReceipt(run, entries, target, lookup)
      if (sha) {
        verifiedReceipts++
        evidence.update(sha)
      }
    }
    if (run.started) {
      dispatched++
      if (entries.some((e) => e.meter === "run_ms" && e.rule === "execution-v2")) observedStarts++
      else requireMatch(rehearsal, "legacy_clock")
    }
    if (entries.some((e) => e.meter === "cleanup_ms")) cleanupMeasurements++
    if (run.state === "succeeded") reports[run.finished < target.split ? 0 : 1].cleanSuccesses++
    for (const e of entries) {
      const start = Date.parse(e.start),
        end = Date.parse(e.end)
      for (const [i, [from, to]] of bounds.entries()) {
        const w = reports[i]
        w.units[e.meter] = plus(w.units[e.meter], portion(e.units, start, end, from, to))
        const amount = portion(e.micros, start, end, from, to)
        w.computeMicros = plus(w.computeMicros, amount)
        if (e.meter === "vcpu_ms") w.cpuMicros = plus(w.cpuMicros, amount)
        if (e.meter === "mib_ms") w.memoryMicros = plus(w.memoryMicros, amount)
        if (run.state !== "succeeded")
          w.unsuccessfulComputeMicros = plus(w.unsuccessfulComputeMicros, amount)
      }
    }
  }
  requireMatch(
    reports.every((w, i) => w.cleanSuccesses === successes[i]),
    "successes",
  )
  return {
    dispatched,
    observedStarts,
    cleanupMeasurements,
    verifiedReceipts,
    ...(lookup && { receiptsSha256: evidence.digest("hex") }),
    windows: reports,
    cleanSuccesses: successes[0] + successes[1],
    computeMicros: plus(reports[0].computeMicros, reports[1].computeMicros),
  }
}

export function auditTeamUsage({
  samples: journal,
  ledger,
  target: path,
  hours,
  rehearsal = false,
  receipts = [],
}) {
  let stage = "target"
  try {
    const { value: target, hash: targetSha256 } = readSummary(path, 16384)
    const windows = scope(target)
    stage = "receipts"
    requireMatch(
      Array.isArray(receipts) && (rehearsal || receipts.length) && receipts.length <= 256,
      "receipts",
    )
    const lookup = receipts.length ? nodeReceipts(receipts) : null
    stage = "samples"
    return withScratchDatabase((db) => {
      const sample = samples(db, journal, target, { hours, rehearsal })
      stage = "ledger"
      const { successes, ...capture } = postings(db, ledger, target, windows)
      stage = "allocation"
      const usage = summarize(db, target, windows, successes, sample.rehearsal, lookup)
      return { ok: true, targetSha256, ...sample, ...capture, ...usage, ...limits }
    })
  } catch (err) {
    return { ok: false, blockedAt: err instanceof Mismatch ? err.message : stage, ...limits }
  }
}

if (import.meta.main) {
  let report
  try {
    const { values } = parseArgs({
      options: {
        samples: { type: "string" },
        target: { type: "string" },
        receipts: { type: "string", multiple: true },
        ledger: { type: "string" },
        hours: { type: "string" },
        rehearsal: { type: "boolean" },
      },
    })
    requireMatch(
      values.samples &&
        values.ledger &&
        values.target &&
        (values.rehearsal ? values.hours === undefined : ["48", "72"].includes(values.hours)),
      "usage",
    )
    report = auditTeamUsage({ ...values, hours: values.hours ? Number(values.hours) : undefined })
  } catch {
    report = { ok: false, blockedAt: "usage", ...limits }
  }
  console.log(JSON.stringify(report))
  process.exitCode = report.ok ? 0 : 1
}
