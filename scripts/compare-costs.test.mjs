// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { compare, example } from "./compare-costs.mjs"

const MiB = 1024 * 1024

function evidenceFixture() {
  const data = example()
  data.source = "reported"
  data.basis.workloadRef = "workload-review"
  data.basis.revenueRef = "scenario-revenue"
  for (const [k, d] of Object.entries(data.deployments)) {
    d.pricingRef = `${k}-tariff`
    d.laborRef = `${k}-hours`
    d.latencyRef = `${k}-latency`
  }
  const { entries, windows } = data.ledger
  data.ledger.entries = entries.filter((e) => e.entryId !== "investigate")
  windows[1].expectedEntries = windows[1].expectedEntries.filter((k) => k !== "investigate")
  for (const [i, w] of windows.entries()) {
    w.infrastructureRef = `invoice-${i}`
    w.rejectedRef = `exclusions-${i}`
    w.inventoryRef = `inventory-${i}`
    w.successRef = `outcomes-${i}`
  }
  return data
}

function snapshotFixture() {
  const data = evidenceFixture()
  const { ledger, organizationId, projectId } = data
  ledger.origin = { deploymentId: "demo-deployment", poolId: "pool" }
  const snapshot = {
    format: "sandbox.ledger.v1",
    ...ledger.origin,
    organizationId,
    projectId,
    readAt: "2026-01-05T00:00:00.000Z",
    windows: ledger.windows.map(({ from, to, successes }) => ({ from, to, successes })),
    entries: ledger.entries.filter((e) => e.entryId !== "second-delivery"),
  }
  ledger.entries = []
  return { data, snapshot }
}

test("matches execution meters without losing setup, cleanup or allocated capacity", () => {
  const data = example()
  data.workload = [{ ...data.workload[0], count: 1, memoryMB: 256 }]
  const rates = data.deployments.zeroWarm
  rates.gibSecondMicros = 0
  const plan = () => compare(data).deployments.zeroWarm
  const first = plan()
  assert.deepEqual(first.usage.vcpu_ms, { units: 30_000, micros: 300 })
  assert.deepEqual(first.usage.run_ms, { units: 30_000, micros: 0 })
  assert.deepEqual(first.usage.cleanup_ms, { units: 1_000, micros: 0 })
  assert.deepEqual(first.usage.setup_cleanup_ms, { units: 4_000, micros: 40 })
  assert.equal(first.breakdown.incrementalComputeMicros, 340)
  assert.deepEqual(first.usage.allocated_slot_ms, {
    units: 34_000,
    micros: first.breakdown.allocatedCapacityMicros,
  })
  // The independent scheduler fixture uses the same rate pair and allocation.
  rates.cpuSecondMicros = 100
  rates.gibSecondMicros = 40
  const second = plan()
  assert.deepEqual(second.usage.vcpu_ms, { units: 30_000, micros: 3_000 })
  assert.deepEqual(second.usage.mib_ms, { units: 7_680_000, micros: 300 })
  assert.deepEqual(second.usage.setup_cleanup_ms, { units: 4_000, micros: 440 })
  // A one-millisecond extension can be free after per-attempt rounding.
  rates.coldStartMs = 1
  data.workload[0].cleanupMs = 0
  data.workload[0].durationMs = 1
  const short = plan()
  assert.equal(short.usage.setup_cleanup_ms.micros, 0)
  assert.equal(short.breakdown.incrementalComputeMicros, 2)
})

test("the documented workload matches the example counts and durations", () => {
  const guide = readFileSync(new URL("../deploy/costs.md", import.meta.url), "utf8")
  const rows = guide.matchAll(/^\|[^|]+\|\s*([\d,]+)\s*\|\s*([\d,]+)\s+s\s*\|$/gm)
  const digits = (s) => Number(s.replaceAll(",", ""))
  assert.deepEqual(
    Array.from(rows, ([, count, seconds]) => [digits(count), digits(seconds) * 1000]),
    example().workload.map((w) => [w.count, w.durationMs]),
  )
})

test("same 72 hours and fixed load, no double counting of capacity or failed work", () => {
  const data = example()
  const r = compare(data)
  assert.deepEqual(compare(example()), r)
  assert.equal(r.runs, 2020)
  assert.equal(r.cleanSuccesses, 1900)
  assert.deepEqual(
    r.workload.map((w) => [w.kind, w.count, w.durationMs]),
    [
      ["short", 1200, 30000],
      ["io", 500, 120000],
      ["long", 200, 3600000],
      ["expectedFailure", 100, 60000],
      ["timeout", 8, 180000],
      ["cancel", 12, 15000],
    ],
  )
  assert.equal(r.drill.observationMs, 72 * 3600000)
  assert.equal(r.drill.pauseReplay.length, 6)
  assert.ok(Object.values(r.drill.checks).every(Boolean))
  assert.equal(r.deployments.zeroWarm.warmStarts, 0)
  assert.ok(r.deployments.cappedWarm.warmStarts > 0)
  assert.ok(r.deployments.cappedWarm.queueMs < r.deployments.zeroWarm.queueMs)
  for (const [name, d] of Object.entries(r.deployments)) {
    assert.equal(
      d.totalMicros,
      Object.values(d.breakdown).reduce((n, v) => n + v, 0),
    )
    assert.equal(
      d.totalMicros,
      Object.values(d.usage).reduce((n, v) => n + v.micros, 0),
    )
    assert.equal(
      d.breakdown.allocatedCapacityMicros + d.breakdown.idleCapacityMicros,
      data.deployments[name].capacityMicros,
    )
    assert.equal(d.failedAttempts, 120)
    assert.ok(d.failureCostIncludedMicros > 0)
    assert.equal(d.costPerSuccess, d.totalMicros / 1900)
    assert.equal(d.grossMargin, 1 - d.totalMicros / 210_000_000)
    assert.equal(d.costPerWorkspaceDay, d.totalMicros / 60)
    assert.equal(
      d.stages.reduce((n, s) => n + s.requests, 0),
      r.runs,
    )
    assert.equal(
      d.stages.reduce((n, s) => n + s.completed, 0),
      r.runs,
    )
    assert.equal(d.sensitivity.routine.totalMicros, d.totalMicros)
    assert.ok(d.sensitivity.low.totalMicros < d.sensitivity.peak.totalMicros)
    assert.equal(d.sensitivity.peak.fitsSlotTime, false)
  }
  assert.equal(r.deployments.zeroWarm.breakdown.laborMicros, 37500000)
  assert.equal(r.deployments.zeroWarm.totalMicros, 97244557)
  assert.equal(r.deployments.cappedWarm.totalMicros, 101222701)
  assert.equal(r.deployments.thirdParty.totalMicros, 139235881)
  assert.equal(r.ledger.budgetProjection.hardBlocked, true)
  assert.equal(r.ledger.budgetProjection.softLimitReached, true)
  assert.equal(r.ledger.origin, undefined)
  assert.ok(r.ledger.windows.every((w) => w.observedSuccesses === undefined))
  assert.deepEqual(r.ledgerMinusModel, [])
  assert.equal(r.gates.readyForReview, false)
})

test("adjacent integer windows, late reversal, rejected and unknown charges remain distinct", () => {
  const data = example()
  const {
    windows: [a, b],
    combined,
    duplicateDeliveries,
  } = compare(data).ledger
  assert.deepEqual([a.confirmedMicros, b.confirmedMicros], [48622277, 48622280])
  assert.equal(a.confirmedMicros + b.confirmedMicros, combined.confirmedMicros)
  assert.deepEqual([a.byMeter.monitoring, b.byMeter.monitoring], [250000, 250001])
  assert.deepEqual(a.reversals, ["undo"])
  assert.ok(a.late.includes("replacement"))
  assert.deepEqual(a.rejected, ["excluded"])
  assert.equal(a.rejectedMicros, 500)
  assert.equal(a.expectedRejectedMicros, 500)
  assert.equal(a.reconciliation.rejectedDifferenceMicros, 0)
  assert.equal(b.expectedRejectedMicros, 0)
  assert.equal(a.reconciliation.balanced, true)
  assert.deepEqual(b.unknown, ["investigate"])
  assert.equal(b.reconciliation.differenceMicros, 0)
  assert.equal(b.reconciliation.balanced, false)
  assert.equal(duplicateDeliveries.length, 2)
  assert.equal(combined.costPerSuccessMicros, combined.confirmedMicros / 1900)
  data.ledger.entries.reverse()
  assert.equal(compare(data).ledger.combined.confirmedMicros, combined.confirmedMicros)
})

test("ledger export supplies deliveries and provenance without changing either input", () => {
  const { data, snapshot } = snapshotFixture()
  const before = structuredClone({ data, snapshot })
  const { ledger, gates } = compare(data, snapshot)
  assert.deepEqual({ data, snapshot }, before)
  assert.deepEqual(ledger.origin, { ...data.ledger.origin, readAt: snapshot.readAt })
  assert.equal(ledger.rawDeliveries, snapshot.entries.length)
  assert.equal(ledger.duplicateDeliveries.length, 1)
  assert.equal(ledger.combined.confirmedMicros, 97244557)
  assert.deepEqual(
    ledger.windows.map((w) => w.observedSuccesses),
    [949, 951],
  )
  assert.equal(gates.readyForReview, true)
})

test("a rejected charge mismatch blocks an otherwise matching capture without affecting spend", () => {
  const { data, snapshot } = snapshotFixture()
  snapshot.entries.find((e) => e.entryId === "excluded").micros++
  const { ledger, gates } = compare(data, snapshot)
  const [first, second] = ledger.windows
  assert.equal(first.expectedRejectedMicros, 500)
  assert.equal(first.rejectedMicros, 501)
  assert.equal(first.reconciliation.rejectedDifferenceMicros, 1)
  assert.equal(first.reconciliation.differenceMicros, 0)
  assert.equal(first.reconciliation.balanced, false)
  assert.equal(second.reconciliation.balanced, true)
  assert.equal(ledger.budgetProjection.spentMicros, 97244557)
  assert.equal(ledger.arithmeticBalanced, false)
  assert.equal(gates.readyForReview, false)
  data.ledger.windows[1].infrastructureMicros = null
  assert.equal(compare(data, snapshot).ledger.windows[0].reconciliation.rejectedDifferenceMicros, 1)
})

test("rejected evidence is per window, independently referenced and never inferred from a zero", () => {
  const data = evidenceFixture()
  const [a, b] = data.ledger.windows
  a.expectedRejectedMicros--
  b.expectedRejectedMicros++
  const shifted = compare(data)
  assert.deepEqual(
    shifted.ledger.windows.map((w) => w.reconciliation.rejectedDifferenceMicros),
    [1, -1],
  )
  assert.equal(shifted.gates.readyForReview, false)
  a.expectedRejectedMicros = 500
  b.expectedRejectedMicros = 0
  b.rejectedRef = a.rejectedRef
  assert.equal(compare(data).gates.readyForReview, false)
  b.rejectedRef = null
  assert.equal(compare(data).gates.readyForReview, false)
  b.rejectedRef = "exclusions-1"
  b.expectedRejectedMicros = null
  const missing = compare(data)
  assert.equal(missing.ledger.windows[1].reconciliation.rejectedDifferenceMicros, null)
  assert.equal(missing.ledger.arithmeticBalanced, false)
  assert.ok(missing.gates.blockers.includes("ledger.windows[1].expectedRejectedMicros missing"))
})

test("older input still produces diagnostics, with strict review blocked", () => {
  const data = evidenceFixture()
  for (const w of data.ledger.windows) {
    delete w.expectedRejectedMicros
    delete w.rejectedRef
  }
  const raw = cli(["--input", "-"], JSON.stringify(data))
  assert.equal(raw.status, 0)
  const { ledger, gates } = JSON.parse(raw.stdout)
  assert.equal(ledger.combined.rejectedMicros, 500)
  assert.equal(ledger.windows[0].reconciliation.rejectedDifferenceMicros, null)
  assert.equal(gates.readyForReview, false)
  assert.equal(cli(["--input", "-", "--strict"], JSON.stringify(data)).status, 2)
})

test("equal total successes cannot hide window mismatches or replace independent counts", () => {
  const { data, snapshot } = snapshotFixture()
  snapshot.windows[0].successes--
  snapshot.windows[1].successes++
  const before = structuredClone({ data, snapshot })
  const { ledger, gates } = compare(data, snapshot)
  assert.deepEqual({ data, snapshot }, before)
  for (const [i, w] of ledger.windows.entries()) {
    assert.equal(w.observedSuccesses, snapshot.windows[i].successes)
    assert.equal(w.successes, data.ledger.windows[i].successes)
    assert.equal(w.costPerSuccessMicros, w.confirmedMicros / w.successes)
    assert.ok(gates.blockers.includes(`ledger.windows[${i}] success count mismatch`))
  }
  assert.equal(gates.readyForReview, false)
})

test("a snapshot cannot close a future period or include later postings", () => {
  const { data, snapshot } = snapshotFixture()
  snapshot.readAt = snapshot.windows[0].to
  const { gates } = compare(data, snapshot)
  assert.equal(gates.readyForReview, false)
  assert.ok(gates.blockers.includes("ledger window still open"))
  assert.ok(gates.blockers.includes("ledger posting after snapshot"))
})

test("ledger export requires origin, empty input entries and matching scope and dates", () => {
  const { data, snapshot } = snapshotFixture()
  const { origin, entries, ...base } = data.ledger
  for (const ledger of [
    { ...base, entries },
    { ...base, origin },
    { ...base, entries, origin: { deploymentId: origin.deploymentId } },
    { ...data.ledger, entries: [snapshot.entries[0]] },
  ]) {
    assert.throws(() => compare({ ...data, ledger }, snapshot))
  }

  const [a, b] = snapshot.windows
  const split = "2026-01-02T13:00:00.000Z"
  for (const change of [
    { deploymentId: "other" },
    { poolId: "other" },
    { projectId: "other" },
    { organizationId: "other" },
    { format: "sandbox.ledger.v2" },
    { readAt: "2026-01-05T00:00:00Z" },
    { balance: 0 },
    { entries: null },
    { entries: [{ ...snapshot.entries[0], micros: -1 }] },
    { windows: [a] },
    { windows: [a, { ...b, successes: -1 }] },
    { windows: [{ ...a, from: "2025-12-31T23:00:00.000Z" }, b] },
    {
      windows: [
        { ...a, to: split },
        { ...b, from: split },
      ],
    },
    { windows: [a, { ...b, to: "2026-01-04T01:00:00.000Z" }] },
  ]) {
    assert.throws(() => compare(data, { ...snapshot, ...change }), JSON.stringify(change))
  }
})

test("point measurements on a shared boundary occur in the second window only", () => {
  const data = example()
  const boundary = data.ledger.windows[1].from
  data.ledger.entries.push({
    ...data.ledger.entries[0],
    entryId: "point",
    startAt: boundary,
    endAt: boundary,
    units: 1,
    micros: 3,
  })
  const [first, second] = compare(data).ledger.windows
  assert.equal(first.sourceIds.includes("point"), false)
  assert.deepEqual(second.reconciliation.unexpected, ["point"])
  assert.equal(second.reconciliation.differenceMicros, 3)
})

test("correcting unknown usage needs its exact reversal and verified replacement", () => {
  const data = example()
  const row = data.ledger.entries.find((e) => e.entryId === "investigate")
  const undo = {
    ...row,
    entryId: "reverse",
    disposition: "reversal",
    reverses: row.entryId,
    evidence: "ref-reverse",
  }
  const replacement = {
    ...row,
    entryId: "measured",
    disposition: "confirmed",
    corrects: row.entryId,
    evidence: "ref-confirmed",
    micros: 75,
    units: 1234,
  }
  data.ledger.entries.push(replacement)
  assert.throws(() => compare(data), /correction/)
  data.ledger.entries.push(undo)
  const w = data.ledger.windows[1]
  w.expectedEntries.push("reverse", "measured")
  w.infrastructureMicros += 75
  const result = compare(data)
  assert.equal(result.ledger.arithmeticBalanced, true)
  assert.equal(result.ledger.combined.confirmedMicros, 97244557 + 75)
  assert.deepEqual(result.ledger.combined.unknown, [])
  assert.equal(result.gates.readyForReview, false)
})

test("a reversed unknown stays unresolved until there is a live measured replacement", () => {
  const data = evidenceFixture()
  const w = data.ledger.windows[1]
  const unknown = example().ledger.entries.find((e) => e.entryId === "investigate")
  const reverse = {
    ...unknown,
    entryId: "reverse",
    reverses: unknown.entryId,
    disposition: "reversal",
    evidence: "proof",
  }
  data.ledger.entries.push(unknown, reverse)
  w.expectedEntries.push(unknown.entryId, reverse.entryId)
  const unresolved = () => {
    const r = compare(data)
    assert.deepEqual(r.ledger.combined.unknown, [unknown.entryId])
    assert.deepEqual(r.ledger.windows[1].reconciliation.unknown, [unknown.entryId])
    assert.equal(r.ledger.arithmeticBalanced, false)
    assert.equal(r.gates.readyForReview, false)
  }
  unresolved()
  const measured = {
    ...unknown,
    entryId: "measured",
    corrects: unknown.entryId,
    disposition: "rejected",
    evidence: "proof",
    endAt: unknown.startAt,
    units: 0,
    micros: 0,
  }
  data.ledger.entries.push(measured)
  w.expectedEntries.push(measured.entryId)
  unresolved()
  measured.disposition = "confirmed"
  assert.equal(compare(data).gates.readyForReview, true)
  const { corrects, ...observation } = measured
  data.ledger.entries.push({
    ...observation,
    entryId: "undo-measured",
    reverses: measured.entryId,
    disposition: "reversal",
  })
  w.expectedEntries.push("undo-measured")
  unresolved()
  data.ledger.entries.push({ ...measured, entryId: "final", corrects: measured.entryId })
  w.expectedEntries.push("final")
  assert.equal(compare(data).gates.readyForReview, true)
})

test("equal posting times cannot conceal a cyclic correction or two replacements", () => {
  const data = example()
  const { entries } = data.ledger
  const original = entries.find((e) => e.entryId === "initial")
  const replacement = entries.find((e) => e.entryId === "replacement")
  const { corrects, ...reading } = replacement
  entries.push({
    ...reading,
    entryId: "second-undo",
    disposition: "reversal",
    reverses: reading.entryId,
  })
  original.corrects = reading.entryId
  original.recordedAt = reading.recordedAt
  assert.throws(() => compare(data), /cyclic correction/)
  delete original.corrects
  entries.push({ ...replacement, entryId: "fork", startAt: data.ledger.windows[1].from })
  assert.throws(() => compare(data), /mismatched correction/)
})

test("raw delivery conflicts and invalid adjustment chains fail closed", () => {
  for (const change of [
    (entries) => entries.push({ ...entries[0], micros: 1 }),
    (entries) => entries.push({ ...entries[0], entryId: "alias", units: 2 }),
    (entries) => entries.push({ ...entries.find((e) => e.entryId === "undo"), entryId: "undo-again" }),
    (entries) => {
      entries.find((e) => e.entryId === "undo").reverses = "nonexistent"
    },
    (entries) => {
      entries.find((e) => e.entryId === "undo").units = 2
    },
    (entries) => {
      entries.find((e) => e.entryId === "replacement").resourceId = "different"
    },
    (entries) => {
      entries.find((e) => e.entryId === "investigate").micros = 0
    },
  ]) {
    const data = example()
    change(data.ledger.entries)
    assert.throws(() => compare(data), /conflicting|reversal|correction|invalid amount/)
  }
})

test("missing, unexpected, duplicate and unevidenced amounts cannot authorize settlement", () => {
  const data = evidenceFixture()
  const check = compare(data)
  assert.equal(check.gates.readyForReview, true)
  assert.equal(check.gates.costsProven, false)
  assert.equal(check.gates.settled, false)
  assert.equal(check.gates.billingAuthorized, false)
  assert.equal(check.gates.platformVerified, false)
  data.source = "synthetic"
  assert.equal(compare(data).gates.readyForReview, false)
  data.source = "reported"
  data.deployments.thirdParty.pricingRef = null
  assert.equal(compare(data).gates.readyForReview, false)
  const [first, second] = data.ledger.windows
  const absent = first.expectedEntries.shift()
  first.expectedEntries.push("missing", "missing")
  second.infrastructureMicros += 2
  const [a, b] = compare(data).ledger.windows
  assert.deepEqual(a.reconciliation.unexpected, [absent])
  assert.equal(a.reconciliation.duplicates, 1)
  assert.deepEqual(a.duplicateExpectedIds, ["missing"])
  assert.equal(b.reconciliation.differenceMicros, -2)
  second.infrastructureMicros = null
  const r = compare(data)
  assert.equal(r.ledger.windows[1].reconciliation.differenceMicros, null)
  assert.equal(r.ledger.arithmeticBalanced, false)
  assert.ok(r.ledger.windows[0].reconciliation.missing.includes("missing"))
})

test("projected reservations include the existing hold and block at the hard limit", () => {
  const data = evidenceFixture()
  const p = compare(data).ledger.budgetProjection
  data.budget.hardLimitMicros = p.spentMicros + p.reservedMicros + p.nextReserveMicros
  assert.equal(compare(data).ledger.budgetProjection.hardBlocked, false)
  data.budget.hardLimitMicros--
  assert.equal(compare(data).ledger.budgetProjection.hardBlocked, true)
})

test("unknown revenue and zero successes or workspace days have no invented denominator", () => {
  const data = example()
  data.workload = data.workload.filter((w) => w.kind === "expectedFailure")
  data.basis.revenueMicros = null
  data.basis.activeWorkspaceDays = 0
  for (const w of data.ledger.windows) w.successes = 0
  const r = compare(data)
  assert.equal(r.deployments.zeroWarm.grossMargin, null)
  assert.equal(r.deployments.zeroWarm.costPerSuccess, null)
  assert.equal(r.deployments.zeroWarm.costPerWorkspaceDay, null)
  assert.equal(r.ledger.combined.costPerSuccessMicros, null)
  assert.ok(r.deployments.zeroWarm.totalMicros > 0)
})

test("crossover classifications include parallel, unreachable and reverse slopes", () => {
  const data = example()
  const base = compare(data)
  assert.ok(Math.abs(base.crossovers.zeroWarm.utilization - 0.30454743759759223) < 1e-12)
  assert.equal(base.crossovers.zeroWarm.relation, "ownedLowerAbove")
  const d = data.deployments
  d.thirdParty = structuredClone(d.zeroWarm)
  assert.deepEqual(compare(data).crossovers.zeroWarm, { utilization: null, relation: "identical" })
  d.thirdParty.capacityMicros = 0
  assert.equal(compare(data).crossovers.zeroWarm.relation, "thirdPartyLower")
  d.thirdParty.cpuSecondMicros++
  assert.equal(compare(data).crossovers.zeroWarm.utilization, null)
  d.thirdParty.capacityMicros = 46_000_000
  d.thirdParty.cpuSecondMicros = 0
  assert.equal(compare(data).crossovers.zeroWarm.relation, "ownedLowerBelow")
})

test("lost domain capacity, excessive recovery and delayed cleanup cannot pass a drill", () => {
  const data = evidenceFixture()
  data.drill.domainSlots = [6, 1]
  data.drill.restoredAt = "2026-01-02T13:00:00.000Z"
  data.drill.recoveryPointAt = "2026-01-02T11:00:00.000Z"
  data.deployments.thirdParty.queueMs = 1000000
  const r = compare(data)
  for (const k of ["capacity", "recoveryPoint", "recoveryTime", "drainedAfterTenMinutes"])
    assert.equal(r.drill.checks[k], false)
  assert.equal(r.gates.readyForReview, false)
})

test("one invoice, inventory or outcome reference cannot stand for two windows", () => {
  for (const key of ["inventoryRef", "infrastructureRef", "successRef"]) {
    const d = evidenceFixture()
    d.ledger.windows[0][key] = d.ledger.windows[1][key]
    const report = compare(d)
    assert.equal(report.gates.readyForReview, false)
    assert.ok(report.gates.blockers.includes(`ledger.windows[1].${key} reused`))
  }
})

test("storage totals and signed differences preserve single-byte milliseconds beyond 2^53", () => {
  for (const meter of ["volume_byte_ms", "snapshot_byte_ms", "replica_byte_ms"]) {
    const d = evidenceFixture()
    const units = d.deployments.zeroWarm.meters[meter]
    d.ledger.entries.find((e) => e.entryId === meter + "-0").units = Number.MAX_SAFE_INTEGER
    d.ledger.entries.find((e) => e.entryId === meter + "-1").units = 2
    units.units = "9007199254740993"
    const report = compare(d)
    assert.equal(report.gates.readyForReview, true)
    assert.equal(report.ledger.combined.units[meter], "9007199254740993")
    assert.equal(report.ledger.windows[0].units[meter], Number.MAX_SAFE_INTEGER)
    for (const [expected, deltaUnits] of [
      ["9007199254740992", 1],
      [0, "9007199254740993"],
      ["278313880780800001", "-269306681526059008"],
    ]) {
      units.units = expected
      const changed = compare(d)
      assert.deepEqual(changed.ledgerMinusModel, [{ meter, deltaMicros: 0, deltaUnits }])
      assert.equal(changed.gates.readyForReview, false)
    }
    for (const invalid of [
      2 ** 53,
      "9007199254740991",
      "09",
      "-9007199254740992",
      "9007199254740992.0",
      "1e16",
      "1".repeat(36),
    ]) {
      units.units = invalid
      assert.throws(() => compare(d))
    }
    units.units = "9007199254740993"
    units.micros = "9007199254740993"
    assert.throws(() => compare(d))
  }
  const d = evidenceFixture()
  d.deployments.zeroWarm.meters.database.units = "9007199254740993"
  assert.throws(() => compare(d))
})

test("strict input rejects bad dates, noncontiguous windows, invalid meters and unsafe integers", () => {
  for (const change of [
    (d) => {
      d.untrusted = 1
    },
    (d) => {
      d.ledger.windows[1].from = "2026-01-02T12:00:01.000Z"
    },
    (d) => {
      d.ledger.entries[0].startAt = "2026-02-30T00:00:00.000Z"
    },
    (d) => {
      d.ledger.entries[0].meter = "other"
    },
    (d) => {
      d.ledger.entries[0].micros = Number.MAX_SAFE_INTEGER + 1
    },
    (d) => {
      d.ledger.windows[0].expectedRejectedMicros = -1
    },
    (d) => {
      d.ledger.windows[0].expectedRejectedMicros = Number.MAX_SAFE_INTEGER + 1
    },
    (d) => {
      d.ledger.windows[0].rejectedRef = ""
    },
    (d) => {
      d.deployments.zeroWarm.capacityMicros = Number.MAX_SAFE_INTEGER
    },
    (d) => {
      d.deployments.zeroWarm.warmCap = 1
    },
    (d) => {
      d.deployments.cappedWarm.warmCap = 0
    },
    (d) => {
      d.workload[0].count = -1
    },
    (d) => {
      d.ledger.windows.pop()
    },
    (d) => {
      d.budget.softLimitMicros = 100000001
    },
    (d) => {
      d.workload[0].durationMs = null
    },
  ]) {
    const data = example()
    change(data)
    assert.throws(() => compare(data))
  }
})

function cli(args, input) {
  const script = fileURLToPath(new URL("./compare-costs.mjs", import.meta.url))
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    input,
    maxBuffer: 96 * MiB,
    timeout: 30000,
  })
}

test("Node CLI round trip and distinct invalid input and blocked review exits", () => {
  const sample = cli(["--example"])
  assert.equal(sample.status, 0)
  const strict = cli(["--input", "-", "--strict"], sample.stdout)
  assert.equal(strict.status, 2)
  assert.deepEqual(JSON.parse(strict.stdout), JSON.parse(cli([]).stdout))
  const invalid = cli(["--input", "-"], "{do-not-echo}")
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stdout, "")
  assert.doesNotMatch(invalid.stderr, /do-not-echo/)
  assert.equal(cli(["--input", "-", "--strict"], JSON.stringify(evidenceFixture())).status, 0)
})

function comparisonFiles(t) {
  const dir = mkdtempSync(join(tmpdir(), "compare-costs-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { input: join(dir, "input.json"), ledger: join(dir, "ledger.json") }
}

test("Node CLI reads --ledger alongside --input and rejects --ledger alone", (t) => {
  const { input, ledger } = comparisonFiles(t)
  const { data, snapshot } = snapshotFixture()
  writeFileSync(input, JSON.stringify(data))
  writeFileSync(ledger, JSON.stringify(snapshot))
  const result = cli(["--input", input, "--ledger", ledger, "--strict"])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(JSON.stringify(compare(data, snapshot))))
  assert.equal(cli(["--ledger", ledger]).status, 1)
})

test("CLI rejects duplicate figures in either input while allowing escaped keys and whitespace", (t) => {
  const { input } = comparisonFiles(t)
  const { data, snapshot } = snapshotFixture()
  const formatted = JSON.stringify(data, null, "\t").replaceAll("\n", "\r\n")
  const readings = JSON.stringify(snapshot).replaceAll('"micros":', '"m\\u0069cros" \t:\n')
  writeFileSync(input, formatted)
  const args = ["--input", input, "--ledger", "-", "--strict"]
  assert.equal(cli(args, readings).status, 0)
  const decimal = JSON.stringify(snapshot).replace(/"micros":(\d+)/, '"micros":$1.0')
  assert.equal(cli(args, decimal).status, 1)
  const duplicate = (result) => {
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, /duplicate JSON key/)
    assert.doesNotMatch(result.stderr, /do-not-echo/)
  }
  duplicate(cli(args, readings.replace('"m\\u0069cros"', '"micros":"do-not-echo", "m\\u0069cros"')))
  writeFileSync(input, formatted.replace('"expectedRejectedMicros"', '"expectedRejectedMicros": 42, $&'))
  duplicate(cli(args, JSON.stringify(snapshot)))
})

test("inline JSON on stdin accepts 16 MiB and rejects one more byte", () => {
  const raw = JSON.stringify(evidenceFixture()).padEnd(16 * MiB)
  const args = ["--input", "-", "--strict"]
  assert.equal(cli(args, raw).status, 0)
  const tooLarge = cli(args, `${raw}\n`)
  assert.equal(tooLarge.status, 1)
  assert.equal(tooLarge.stdout, "")
  assert.match(tooLarge.stderr, /16 MiB/)
})

test("a 32 MiB ledger with 50,000 deliveries yields complete compact review evidence", (t) => {
  const { input, ledger } = comparisonFiles(t)
  const { data, snapshot } = snapshotFixture()
  const excluded = snapshot.entries.find((e) => e.entryId === "excluded")
  // Long IDs recur in both windows, the combined inventory and the late and rejected lists.
  while (snapshot.entries.length < 50_000) {
    const entryId = String(snapshot.entries.length).padStart(128, "r")
    snapshot.entries.push({
      ...excluded,
      entryId,
      resourceId: entryId,
      evidence: entryId,
      startAt: snapshot.windows[0].from,
      endAt: snapshot.windows[1].to,
      recordedAt: snapshot.readAt,
      micros: 0,
    })
    for (const w of data.ledger.windows) w.expectedEntries.push(entryId)
  }
  const last = snapshot.entries.at(-1)
  assert.throws(
    () => compare(data, { ...snapshot, entries: [...snapshot.entries, last] }),
    /invalid array length at entries/,
  )
  const raw = JSON.stringify(snapshot)
  assert.ok(Buffer.byteLength(raw) > 16 * MiB)
  assert.ok(Buffer.byteLength(raw) <= 32 * MiB)
  writeFileSync(input, JSON.stringify(data).padEnd(16 * MiB))
  writeFileSync(ledger, raw.padEnd(32 * MiB))
  const args = ["--input", input, "--ledger", ledger, "--strict"]
  const result = cli(args)
  assert.equal(result.status, 0, result.stderr)
  const bytes = Buffer.byteLength(result.stdout)
  t.diagnostic(`Unpadded ledger ${Buffer.byteLength(raw)} bytes, costs.json ${bytes} bytes`)
  assert.ok(bytes > 64 * MiB && bytes <= 96 * MiB)
  assert.equal(result.stdout.indexOf("\n"), result.stdout.length - 1)
  const { gates, ledger: report } = JSON.parse(result.stdout)
  assert.equal(gates.readyForReview, true)
  assert.equal(report.rawDeliveries, 50_000)
  assert.equal(report.duplicateDeliveries.length, 1)
  assert.equal(report.sources.length, 49_999)
  assert.deepEqual(report.sources.at(-1), last)
  assert.equal(report.combined.sourceIds.length, report.sources.length)
  assert.ok(report.combined.late.includes(last.entryId))
  for (const [i, w] of report.windows.entries()) {
    assert.equal(w.sourceIds.length, data.ledger.windows[i].expectedEntries.length)
    assert.ok(w.late.includes(last.entryId))
    assert.ok(w.rejected.includes(last.entryId))
    assert.deepEqual(w.reversals, ["undo"])
    assert.ok(w.reconciliation.balanced)
  }

  appendFileSync(ledger, "\n")
  const tooLarge = cli(args)
  assert.equal(tooLarge.status, 1)
  assert.equal(tooLarge.stdout, "")
  assert.match(tooLarge.stderr, /32 MiB/)
})

test("standby is included once, a pay-per-use plan has no reserved idle charge, and zero failures cost zero", () => {
  const data = example()
  data.workload = data.workload.filter((w) => w.kind === "short")
  const { zeroWarm, thirdParty } = compare(data).deployments
  assert.equal(zeroWarm.standbyIncludedMicros, data.deployments.zeroWarm.capacityMicros / 2)
  assert.ok(zeroWarm.breakdown.idleCapacityMicros > zeroWarm.standbyIncludedMicros)
  assert.equal(thirdParty.standbyIncludedMicros, 0)
  assert.equal(thirdParty.usage.idle_ms.units, 0)
  assert.equal(zeroWarm.failureCostIncludedMicros, 0)
  assert.equal(zeroWarm.priceSensitivity.laborMicros.plus20TotalMicros - zeroWarm.totalMicros, 7500000)
})
