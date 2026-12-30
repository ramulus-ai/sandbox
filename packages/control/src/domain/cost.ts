// SPDX-License-Identifier: AGPL-3.0-only

import { type Allocation, type Rates, requireState } from "./model.ts"

export const meters = [
  "vcpu_ms",
  "mib_ms",
  "run_ms",
  "wait_ms",
  "cleanup_ms",
  // Independent infrastructure measurements. Scheduler execution records
  // continue to own CPU and memory during the measured run only.
  "allocated_slot_ms",
  "setup_cleanup_ms",
  "volume_byte_ms",
  "snapshot_byte_ms",
  "replica_byte_ms",
  "network_in_bytes",
  "network_out_bytes",
  "object_requests",
  "identity",
  "monitoring",
  "database",
  "idle_ms",
  "backup_drill_ms",
  "support_ms",
  "operations_ms",
] as const
export type Meter = (typeof meters)[number]
export interface Measurement {
  entryId: string
  resourceId: string
  runId?: string
  attemptId?: string
  meter: Meter
  rule: string
  evidence: string
  startAt: string
  endAt: string
  units: number | null
  micros: number | null
  disposition: "confirmed" | "unknown" | "rejected"
  corrects?: string
}
export interface Entry extends Omit<Measurement, "disposition"> {
  disposition: Measurement["disposition"] | "reversal"
  reverses?: string
  recordedAt: string
}

export function safe(n: bigint) {
  requireState(
    n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER),
    422,
    "accounting_overflow",
  )
  return Number(n)
}
function price(units: number, rate: number, scale: bigint) {
  return safe((BigInt(units) * BigInt(rate) + scale - 1n) / scale)
}
export function computeCost(rates: Rates, quota: Allocation, durationMs: number) {
  const cpu = price(durationMs * quota.cpus, rates.cpuSecondMicros, 1000n)
  const memory = price(durationMs * quota.memoryMB, rates.gibSecondMicros, 1024000n)
  return { cpu, memory, total: safe(BigInt(cpu) + BigInt(memory)) }
}

// Cumulative rounding ensures adjacent half-open windows add up exactly.
// Corrections are attributed to the original window, with recordedAt retained.
export function portion(n: number, start: number, end: number, from: number, to: number) {
  requireState(from < to && start <= end, 400, "invalid_window")
  if (start === end) return from <= start && start < to ? n : 0
  const until = (t: number) =>
    (BigInt(n) * BigInt(Math.min(end, Math.max(t, start)) - start)) / BigInt(end - start)
  return safe(until(to) - until(from))
}
// Byte-milliseconds for a single GiB exceed Number.MAX_SAFE_INTEGER in
// under three hours. Keep individual postings and all monetary values bounded.
// Use the same wire representation for totals and signed model differences.
export function encodeUnitTotal(meter: Meter, units: bigint): number | string {
  if (
    (meter === "volume_byte_ms" || meter === "snapshot_byte_ms" || meter === "replica_byte_ms") &&
    (units > BigInt(Number.MAX_SAFE_INTEGER) || units < BigInt(Number.MIN_SAFE_INTEGER))
  )
    return units.toString()
  return safe(units)
}

export interface CostWindow {
  from: string
  to: string
  byMeter: Partial<Record<Meter, number>>
  units: Partial<Record<Meter, number | string>>
  confirmedMicros: number
  rejectedMicros: number
  unknown: string[]
  late: string[]
  reversals: string[]
  sourceIds: string[]
  costPerSuccessMicros: number | null
}

type Charge = Pick<
  Entry,
  "entryId" | "meter" | "startAt" | "endAt" | "recordedAt" | "units" | "micros" | "disposition"
>
export function accumulateCosts(from: string, to: string, successes: number) {
  const a = Date.parse(from),
    b = Date.parse(to)
  requireState(a < b && Number.isSafeInteger(successes) && successes >= 0, 400, "invalid_window")
  const result: CostWindow = {
    from,
    to,
    byMeter: {},
    units: {},
    confirmedMicros: 0,
    rejectedMicros: 0,
    unknown: [],
    late: [],
    reversals: [],
    sourceIds: [],
    costPerSuccessMicros: null,
  }
  const quantities = new Map<Meter, bigint>()
  function add(e: Charge, reversed: boolean) {
    const start = Date.parse(e.startAt),
      end = Date.parse(e.endAt)
    if (start >= b || (end === start ? start < a : end <= a)) return
    result.sourceIds.push(e.entryId)
    if (Date.parse(e.recordedAt) >= b) result.late.push(e.entryId)
    if (e.disposition === "reversal") {
      result.reversals.push(e.entryId)
      return
    }
    if (reversed) return
    if (e.disposition === "unknown" || e.micros === null || e.units === null) {
      result.unknown.push(e.entryId)
      return
    }
    requireState(Number.isSafeInteger(e.micros) && e.micros >= 0, 422, "accounting_overflow")
    const value = portion(e.micros, start, end, a, b)
    if (e.disposition === "rejected") {
      result.rejectedMicros = safe(BigInt(result.rejectedMicros) + BigInt(value))
      return
    }
    result.byMeter[e.meter] = safe(BigInt(result.byMeter[e.meter] ?? 0) + BigInt(value))
    requireState(Number.isSafeInteger(e.units) && e.units >= 0, 422, "accounting_overflow")
    const units = BigInt(portion(e.units, start, end, a, b))
    quantities.set(e.meter, (quantities.get(e.meter) ?? 0n) + units)
    result.confirmedMicros = safe(BigInt(result.confirmedMicros) + BigInt(value))
  }
  function finish() {
    for (const [meter, units] of quantities) result.units[meter] = encodeUnitTotal(meter, units)
    if (successes) result.costPerSuccessMicros = result.confirmedMicros / successes
    return result
  }
  return { add, finish }
}

export function costWindow(entries: Entry[], from: string, to: string, successes: number): CostWindow {
  const totals = accumulateCosts(from, to, successes)
  const reversed = new Set(entries.map((e) => e.reverses))
  for (const e of entries) totals.add(e, reversed.has(e.entryId))
  return totals.finish()
}

export interface Settlement {
  window: CostWindow
  infrastructureMicros: number
  // Older inventories can still be inspected. A missing total cannot establish a zero.
  expectedRejectedMicros?: number | null
  expectedEntries: readonly string[]
}
export function reconcile(windows: readonly Settlement[]) {
  requireState(windows.length >= 2, 400, "two_windows_required")
  return windows.map(
    ({ window: w, infrastructureMicros, expectedRejectedMicros, expectedEntries }, i) => {
      const previous = windows[i - 1]
      requireState(
        !previous || Date.parse(previous.window.to) === Date.parse(w.from),
        400,
        "noncontiguous_windows",
      )
      requireState(
        Number.isSafeInteger(infrastructureMicros) &&
          infrastructureMicros >= 0 &&
          (expectedRejectedMicros == null ||
            (Number.isSafeInteger(expectedRejectedMicros) && expectedRejectedMicros >= 0)),
        400,
        "invalid_total",
      )
      const actual = new Set(w.sourceIds),
        expected = new Set(expectedEntries)
      const missing = expectedEntries.filter((id) => !actual.has(id))
      const unexpected = w.sourceIds.filter((id) => !expected.has(id))
      const duplicates = w.sourceIds.length - actual.size + expectedEntries.length - expected.size
      const differenceMicros = w.confirmedMicros - infrastructureMicros
      const rejectedDifferenceMicros =
        expectedRejectedMicros == null ? null : w.rejectedMicros - expectedRejectedMicros
      return {
        from: w.from,
        to: w.to,
        missing,
        unexpected,
        duplicates,
        differenceMicros,
        rejectedDifferenceMicros,
        unknown: w.unknown,
        balanced:
          !missing.length &&
          !unexpected.length &&
          !duplicates &&
          differenceMicros === 0 &&
          rejectedDifferenceMicros === 0 &&
          !w.unknown.length,
      }
    },
  )
}

export interface LoadSample {
  runs: number
  successes: number
  coldStartMs: number
  queueMs: number
  activeWorkspaceDays: number
  operationsMs: number
  utilization: number
  fixedMicros: number
  variableMicros: number
  revenueMicros?: number
}
export function compareDeployment(owned: LoadSample, purchased: LoadSample) {
  requireState(owned.runs === purchased.runs && owned.runs > 0, 400, "unmatched_workload")
  function summary(s: LoadSample) {
    requireState(
      s.successes >= 0 &&
        s.successes <= s.runs &&
        s.utilization > 0 &&
        s.utilization <= 1 &&
        Object.values(s).every((v) => Number.isFinite(v) && v >= 0),
      400,
      "invalid_sample",
    )
    const totalMicros = s.fixedMicros + s.variableMicros
    return {
      totalMicros,
      costPerSuccess: s.successes ? totalMicros / s.successes : null,
      costPerWorkspaceDay: s.activeWorkspaceDays ? totalMicros / s.activeWorkspaceDays : null,
      hoursPerThousand: s.operationsMs / 3600 / s.runs,
      failureRate: 1 - s.successes / s.runs,
      coldStartMs: s.coldStartMs,
      queueMs: s.queueMs,
      grossMargin: s.revenueMicros ? 1 - totalMicros / s.revenueMicros : null,
    }
  }
  const savings = purchased.variableMicros - owned.variableMicros
  const fixedPremium = owned.fixedMicros - purchased.fixedMicros
  return {
    owned: summary(owned),
    purchased: summary(purchased),
    breakEvenUtilization: savings > 0 ? Math.max(0, (owned.utilization * fixedPremium) / savings) : null,
  }
}
