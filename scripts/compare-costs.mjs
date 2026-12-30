// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto"
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { check, fields, id, instant, integer, posting, replayStreams, rows } from "./ledger-stream.mjs"
import { adjustments, measurementKey } from "./settlement.mjs"

// Resolve the workspace's own public export without a second root dependency.
const control = createRequire(new URL("../packages/control/package.json", import.meta.url))
const {
  admission,
  computeCost,
  compareDeployment,
  costWindow,
  encodeUnitTotal,
  meters,
  portion,
  reconcile,
  safe,
} = control("@sandbox/control")

const names = ["zeroWarm", "cappedWarm", "thirdParty"]
const kinds = ["short", "io", "long", "expectedFailure", "timeout", "cancel", "platformFailure"]
const fixedMeters = ["volume_byte_ms", "snapshot_byte_ms", "replica_byte_ms", "database", "monitoring"]
const variableMeters = ["network_in_bytes", "network_out_bytes", "object_requests", "identity"]
const laborMeters = ["operations_ms", "support_ms", "backup_drill_ms"]
const hour = 3600000
const MiB = 1024 * 1024
const inputLimitMiB = 16
const ledgerLimitMiB = 32
const reportLimitMiB = 96
const sum = (...values) => safe(values.reduce((acc, n) => acc + BigInt(n), 0n))
const product = (a, b) => safe(BigInt(a) * BigInt(b))
const ratio = (n, m, d) => safe((BigInt(n) * BigInt(m) + BigInt(d) / 2n) / BigInt(d))

function resource(obj, path) {
  integer(obj.cpus, `${path}.cpus`, 1, 256)
  integer(obj.memoryMB, `${path}.memoryMB`, 32, 1048576)
}

function validate(data, stream) {
  fields(data, "input", [
    "version",
    "source",
    "organizationId",
    "projectId",
    "currency",
    "basis",
    "workload",
    "deployments",
    "ledger",
    "budget",
    "drill",
  ])
  check(
    data.version === (stream ? 2 : 1) && ["synthetic", "reported"].includes(data.source),
    "invalid version or source",
  )
  id(data.organizationId, "organizationId")
  id(data.projectId, "projectId")
  check(typeof data.currency === "string" && /^[A-Z]{3}$/.test(data.currency), "invalid currency")
  const b = data.basis
  fields(b, "basis", [
    "region",
    "isolation",
    "retentionDays",
    "peakSlots",
    "rpoMs",
    "rtoMs",
    "activeWorkspaceDays",
    "revenueMicros",
    "workloadRef",
    "revenueRef",
  ])
  id(b.region, "basis.region")
  check(["dedicated", "hardware"].includes(b.isolation), "invalid isolation")
  integer(b.peakSlots, "peakSlots", 1, 4096)
  for (const k of ["retentionDays", "rpoMs", "rtoMs", "activeWorkspaceDays"]) integer(b[k], k)
  if (b.revenueMicros !== null) integer(b.revenueMicros, "revenueMicros")
  for (const k of ["workloadRef", "revenueRef"]) if (b[k] !== null) id(b[k], k)
  rows(data.workload, "workload", 1, kinds.length)
  const seen = new Set()
  const runLimit = stream ? 2_000_000 : 100_000
  let runs = 0
  for (const [i, w] of data.workload.entries()) {
    const p = `workload[${i}]`
    fields(w, p, ["kind", "count", "durationMs", "cleanupMs", "cpus", "memoryMB"])
    check(kinds.includes(w.kind) && !seen.has(w.kind), `invalid or duplicate kind at ${p}`)
    seen.add(w.kind)
    integer(w.count, `${p}.count`, 1, runLimit)
    integer(w.durationMs, `${p}.durationMs`, 1, 86400000)
    integer(w.cleanupMs, `${p}.cleanupMs`, 0, 86400000)
    resource(w, p)
    runs += w.count
  }
  check(runs <= runLimit, "too many modeled runs")
  fields(data.deployments, "deployments", names)
  for (const name of names) {
    const d = data.deployments[name]
    fields(d, name, [
      "capacityMicros",
      "warmCap",
      "warmSlotMicros",
      "coldStartMs",
      "warmStartMs",
      "queueMs",
      "cpuSecondMicros",
      "gibSecondMicros",
      "hourlyMicros",
      "meters",
      "pricingRef",
      "laborRef",
      "latencyRef",
    ])
    for (const k of [
      "capacityMicros",
      "warmSlotMicros",
      "cpuSecondMicros",
      "gibSecondMicros",
      "hourlyMicros",
    ])
      integer(d[k], `${name}.${k}`)
    for (const k of ["coldStartMs", "warmStartMs", "queueMs"]) integer(d[k], `${name}.${k}`, 0, 86400000)
    integer(
      d.warmCap,
      `${name}.warmCap`,
      name === "cappedWarm" ? 1 : 0,
      name === "zeroWarm" ? 0 : b.peakSlots,
    )
    check(d.warmCap > 0 || d.warmSlotMicros === 0, "warm cost without a warm pool")
    for (const k of ["pricingRef", "laborRef", "latencyRef"]) if (d[k] !== null) id(d[k], k)
    fields(d.meters, `${name}.meters`, [...fixedMeters, ...variableMeters, ...laborMeters])
    for (const [k, v] of Object.entries(d.meters)) {
      if (laborMeters.includes(k)) integer(v, `${name}.${k}`)
      else {
        fields(v, `${name}.${k}`, ["units", "micros"])
        if (typeof v.units === "string") {
          check(
            /^[1-9][0-9]{15,34}$/.test(v.units) && encodeUnitTotal(k, BigInt(v.units)) === v.units,
            "invalid aggregate units",
          )
        } else integer(v.units, `${name}.${k}.units`)
        integer(v.micros, `${name}.${k}.micros`)
      }
    }
  }
  const { ledger, budget, drill } = data
  fields(ledger, "ledger", ["deployment", "windows", stream ? "origin" : "entries"])
  check(names.includes(ledger.deployment), "invalid ledger deployment")
  rows(ledger.windows, "windows", 2, 2)
  if (stream) fields(ledger.origin, "ledger.origin", ["deploymentId", "poolId"])
  else rows(ledger.entries, "entries")
  for (const [i, w] of ledger.windows.entries()) {
    const p = `windows[${i}]`
    fields(
      w,
      p,
      [
        "from",
        "to",
        "successes",
        "infrastructureMicros",
        ...(stream ? [] : ["expectedEntries"]),
        "inventoryRef",
        "infrastructureRef",
        "successRef",
      ],
      ["expectedRejectedMicros", "rejectedRef"],
    )
    check(
      instant(w.from, p) < instant(w.to, p) && (!i || w.from === ledger.windows[i - 1].to),
      "two positive contiguous windows required",
    )
    integer(w.successes, `${p}.successes`)
    if (w.infrastructureMicros !== null) integer(w.infrastructureMicros, `${p}.infrastructureMicros`)
    if (w.expectedRejectedMicros != null)
      integer(w.expectedRejectedMicros, `${p}.expectedRejectedMicros`)
    if (w.rejectedRef != null) id(w.rejectedRef, `${p}.rejectedRef`)
    if (!stream && w.expectedEntries !== null) {
      rows(w.expectedEntries, `${p}.expectedEntries`)
      for (const value of w.expectedEntries) id(value, `${p}.expectedEntries`)
    }
    for (const k of ["inventoryRef", "infrastructureRef", "successRef"])
      if (w[k] !== null) id(w[k], `${p}.${k}`)
  }
  const from = Date.parse(ledger.windows[0].from),
    to = Date.parse(ledger.windows[1].to)
  check(to - from <= 366 * 24 * hour, "observation exceeds 366 days")
  fields(budget, "budget", [
    "softLimitMicros",
    "hardLimitMicros",
    "reservedMicros",
    "cpus",
    "memoryMB",
    "timeoutSeconds",
  ])
  resource(budget, "budget")
  integer(budget.timeoutSeconds, "budget.timeoutSeconds", 1, 86400)
  for (const k of ["softLimitMicros", "hardLimitMicros", "reservedMicros"]) integer(budget[k], k)
  check(budget.softLimitMicros <= budget.hardLimitMicros, "soft limit exceeds hard limit")
  fields(drill, "drill", [
    "domainSlots",
    "failedDomain",
    "unavailableAt",
    "restoredAt",
    "recoveryPointAt",
  ])
  rows(drill.domainSlots, "domainSlots", 2, 2)
  for (const value of drill.domainSlots) integer(value, "domainSlots", 1, 4096)
  integer(drill.failedDomain, "failedDomain", 0, 1)
  const down = instant(drill.unavailableAt, "unavailableAt"),
    up = instant(drill.restoredAt, "restoredAt")
  const point = instant(drill.recoveryPointAt, "recoveryPointAt")
  check(from <= point && point <= down && from < down && down < up && up < to, "invalid outage timeline")
  return { from, to, down, up, point, runs }
}

// Mirror the project's two idempotency checks. The original posting time wins
// when the same observation arrives again, even under a new delivery ID.
function replay(entries, { from, to }) {
  const ids = new Map(),
    dimensions = new Map(),
    canonical = new Map()
  const duplicateDeliveries = []
  const fingerprint = (e) =>
    JSON.stringify([measurementKey(e), e.rule, e.evidence, e.units, e.micros, e.disposition, e.reverses])
  const ordered = [...entries].sort((a, b) => {
    const x = a?.recordedAt,
      y = b?.recordedAt
    return x === y ? 0 : x < y ? -1 : 1
  })
  for (const [i, e] of ordered.entries()) {
    const p = `entries[${i}]`
    const reverse = posting(e, p, from, to, meters)
    const dimension = measurementKey(e)
    const prior = ids.get(e.entryId) ?? (!reverse && dimensions.get(dimension))
    if (prior) {
      check(fingerprint(prior) === fingerprint(e), `conflicting delivery at ${p}`)
      ids.set(e.entryId, prior)
      duplicateDeliveries.push({
        entryId: e.entryId,
        canonicalId: prior.entryId,
        recordedAt: e.recordedAt,
      })
      continue
    }
    ids.set(e.entryId, e)
    canonical.set(e.entryId, e)
    if (!reverse) dimensions.set(dimension, e)
  }
  return { canonical, duplicateDeliveries, ...adjustments(canonical) }
}

function ledgerReport(data, span, blockers) {
  const { ledger } = data
  const { canonical, duplicateDeliveries, reversals, unresolved } = replay(ledger.entries, span)
  const entries = [...canonical.values()]
  function totals(from, to, successes) {
    const w = costWindow(entries, from, to, successes)
    // A reversal cancels the amount. Only a live measurement resolves an unknown.
    w.unknown = w.sourceIds.filter((key) => unresolved.has(key))
    return w
  }
  const windows = ledger.windows.map((w) => totals(w.from, w.to, w.successes))
  const complete = ledger.windows.every(
    (w) => w.expectedEntries !== null && w.infrastructureMicros !== null,
  )
  const differences = complete
    ? reconcile(ledger.windows.map((w, i) => ({ ...w, window: windows[i] })))
    : null
  const references = ledger.windows.flatMap((w) => [
    w.inventoryRef,
    w.infrastructureRef,
    w.rejectedRef,
    w.successRef,
  ])
  const reports = windows.map((w, i) => {
    const raw = ledger.windows[i],
      owner = `ledger.windows[${i}]`
    const diff = differences?.[i]
    for (const key of [
      "inventoryRef",
      "infrastructureRef",
      "rejectedRef",
      "successRef",
      "expectedEntries",
      "infrastructureMicros",
      "expectedRejectedMicros",
    ]) {
      if (raw[key] == null) blockers.push(`${owner}.${key} missing`)
    }
    for (const key of ["inventoryRef", "infrastructureRef", "rejectedRef", "successRef"])
      if (raw[key] && references.filter((ref) => ref === raw[key]).length > 1)
        blockers.push(`${owner}.${key} reused`)
    if (!w.sourceIds.length) blockers.push(`${owner} empty`)
    if (!diff?.balanced) blockers.push(`${owner} unresolved`)
    const rejected = w.sourceIds.filter(
      (key) => canonical.get(key).disposition === "rejected" && !reversals.has(key),
    )
    const expected = raw.expectedEntries
    const duplicates = new Set(),
      seen = new Set()
    for (const key of expected ?? []) {
      if (seen.has(key)) duplicates.add(key)
      seen.add(key)
    }
    const actual = new Set(w.sourceIds)
    // Keep partial inventory diagnostics without substituting a zero for a missing invoice.
    const partial = {
      missing: expected?.filter((key) => !actual.has(key)) ?? null,
      unexpected: expected === null ? null : w.sourceIds.filter((key) => !seen.has(key)),
      duplicates: expected === null ? null : expected.length - seen.size,
      differenceMicros:
        raw.infrastructureMicros === null ? null : w.confirmedMicros - raw.infrastructureMicros,
      rejectedDifferenceMicros:
        raw.expectedRejectedMicros == null ? null : w.rejectedMicros - raw.expectedRejectedMicros,
      unknown: w.unknown,
      balanced: false,
    }
    return {
      ...w,
      successes: raw.successes,
      rejected,
      duplicateExpectedIds: [...duplicates],
      infrastructureMicros: raw.infrastructureMicros,
      expectedRejectedMicros: raw.expectedRejectedMicros ?? null,
      reconciliation: diff ?? partial,
      evidence: {
        inventory: raw.inventoryRef,
        infrastructure: raw.infrastructureRef,
        rejected: raw.rejectedRef ?? null,
        successes: raw.successRef,
      },
    }
  })
  const spent = sum(...windows.map((w) => w.confirmedMicros))
  const successes = sum(...ledger.windows.map((w) => w.successes))
  const combined = totals(windows[0].from, windows[1].to, successes)
  check(
    combined.confirmedMicros === spent &&
      combined.rejectedMicros === sum(...windows.map((w) => w.rejectedMicros)),
    "non-additive windows",
  )
  return {
    deployment: ledger.deployment,
    rawDeliveries: ledger.entries.length,
    duplicateDeliveries,
    // Retain the public measurement fields needed to check signed adjustments and exclusions.
    sources: entries.map((entry) => ({ ...entry })),
    combined,
    windows: reports,
    arithmeticBalanced: differences?.every((d) => d.balanced) ?? false,
    budgetProjection: budgetProjection(data, spent, combined.unknown.length > 0),
  }
}

function budgetProjection(data, spent, unresolved) {
  const { ledger, budget } = data
  const reserve = computeCost(
    data.deployments[ledger.deployment],
    budget,
    budget.timeoutSeconds * 1000,
  ).total
  const committed = sum(spent, budget.reservedMicros)
  return {
    ...budget,
    spentMicros: spent,
    nextReserveMicros: reserve,
    softLimitReached: committed >= budget.softLimitMicros,
    hardBlocked: committed >= budget.hardLimitMicros || reserve > budget.hardLimitMicros - committed,
    unresolved,
  }
}

// Use the same cumulative rounding as the scheduler. Only bounded counters
// live here. The original files remain available for independent review.
function streamReport(data, dir, blockers, onDifference) {
  const { ledger, organizationId, projectId } = data
  const { windows, origin } = ledger
  const expected = { ...origin, organizationId, projectId, windows }
  const bounds = [
    ...windows,
    {
      from: windows[0].from,
      to: windows[1].to,
      successes: sum(windows[0].successes, windows[1].successes),
    },
  ]
  const totals = bounds.map(({ from, to }) => ({
    from,
    to,
    byMeter: {},
    units: {},
    confirmedMicros: 0,
    rejectedMicros: 0,
    sourceCount: 0,
    unknownCount: 0,
    reversalCount: 0,
    rejectedCount: 0,
    lateCount: 0,
  }))
  const quantities = totals.map(() => new Map())
  const ranges = totals.map((w) => [Date.parse(w.from), Date.parse(w.to)])
  const capture = replayStreams(
    dir,
    expected,
    meters,
    (entry, { reversed, unresolved }) => {
      const { meter, disposition, entryId } = entry
      const start = Date.parse(entry.startAt),
        end = Date.parse(entry.endAt)
      for (const [i, w] of totals.entries()) {
        const [from, to] = ranges[i]
        if (start >= to || (start === end ? start < from : end <= from)) continue
        w.sourceCount++
        if (entry.recordedAt >= w.to) w.lateCount++
        if (unresolved) {
          w.unknownCount++
          if (i < 2) onDifference?.(i, "unknown", entryId, 1)
        }
        if (disposition === "reversal") w.reversalCount++
        else if (!reversed && disposition === "rejected") {
          w.rejectedCount++
          w.rejectedMicros = sum(w.rejectedMicros, portion(entry.micros, start, end, from, to))
        } else if (!reversed && disposition === "confirmed") {
          const amount = portion(entry.micros, start, end, from, to)
          w.confirmedMicros = sum(w.confirmedMicros, amount)
          w.byMeter[meter] = sum(w.byMeter[meter] ?? 0, amount)
          const units = BigInt(portion(entry.units, start, end, from, to))
          quantities[i].set(meter, (quantities[i].get(meter) ?? 0n) + units)
        }
      }
    },
    onDifference,
  )
  const { files, header, sources, duplicates } = capture
  if (header.readAt < windows[1].to) blockers.push("ledger window still open")
  for (const [i, w] of totals.entries()) {
    for (const [meter, units] of quantities[i]) w.units[meter] = encodeUnitTotal(meter, units)
    w.costPerSuccessMicros = bounds[i].successes ? w.confirmedMicros / bounds[i].successes : null
  }
  const references = new Set()
  const reports = windows.map((raw, i) => {
    const w = totals[i],
      owner = `ledger.windows[${i}]`
    const {
      inventoryRef: inventory,
      infrastructureRef: infrastructure,
      rejectedRef: rejected,
      successRef: successes,
    } = raw
    const evidence = { inventory, infrastructure, rejected: rejected ?? null, successes }
    for (const value of Object.values(evidence)) {
      if (!value || references.has(value)) blockers.push(`${owner} missing or repeated reference`)
      references.add(value)
    }
    const { infrastructureMicros, expectedRejectedMicros = null } = raw
    const { missing, unexpected, duplicates } = capture.differences[i]
    const differenceMicros =
      infrastructureMicros === null ? null : w.confirmedMicros - infrastructureMicros
    const rejectedDifferenceMicros =
      expectedRejectedMicros === null ? null : w.rejectedMicros - expectedRejectedMicros
    const balanced =
      w.sourceCount > 0 &&
      !missing &&
      !unexpected &&
      !duplicates &&
      !w.unknownCount &&
      differenceMicros === 0 &&
      rejectedDifferenceMicros === 0
    if (!balanced) blockers.push(`${owner} unresolved`)
    const observedSuccesses = header.windows[i].successes
    if (observedSuccesses !== raw.successes) blockers.push(`${owner} success count mismatch`)
    return {
      ...w,
      evidence,
      infrastructureMicros,
      expectedRejectedMicros,
      successes: raw.successes,
      observedSuccesses,
      expectedCount: capture.counts[i],
      reconciliation: {
        missing,
        unexpected,
        duplicates,
        differenceMicros,
        rejectedDifferenceMicros,
        balanced,
      },
    }
  })
  const combined = totals[2]
  for (const key of ["confirmedMicros", "rejectedMicros"])
    check(combined[key] === sum(totals[0][key], totals[1][key]), "non-additive windows")
  return {
    deployment: ledger.deployment,
    origin: { ...origin, readAt: header.readAt },
    files,
    rawDeliveries: sources + duplicates,
    duplicateCount: duplicates,
    combined,
    windows: reports,
    arithmeticBalanced: reports.every((w) => w.reconciliation.balanced),
    budgetProjection: budgetProjection(data, combined.confirmedMicros, combined.unknownCount > 0),
  }
}

function timeline(data, span) {
  const length = span.to - span.from
  const capacity = product(length, data.basis.peakSlots)
  let busy = 0,
    successes = 0
  for (const w of data.workload) {
    busy = sum(busy, product(w.count, w.durationMs + w.cleanupMs))
    if (["short", "io", "long"].includes(w.kind)) successes += w.count
  }
  check(busy <= capacity, "workload exceeds reference capacity")
  check(span.runs * data.basis.peakSlots <= 20000000, "simulation size exceeds limit")
  const remaining = data.drill.domainSlots[1 - data.drill.failedDomain]
  return { ...span, capacity, busy, successes, remaining }
}

// Merge at most seven sorted arrival sequences. Ties retain the original
// class order. The latest midpoint leaves nominal run and cleanup time.
function* arrivals(workload, trace) {
  const queues = workload.map((w) => {
    const horizon = Math.max(1, trace.to - trace.from - w.durationMs - w.cleanupMs)
    let i = 0
    const next = () => {
      if (i === w.count) return Infinity
      const midpoint = 2 * i + 1
      i++
      const numerator = midpoint * horizon
      // Large windows can exceed the integer precision of the product.
      const offset = Number.isSafeInteger(numerator)
        ? Math.floor(numerator / (2 * w.count))
        : Number((BigInt(midpoint) * BigInt(horizon)) / BigInt(2 * w.count))
      return trace.from + offset
    }
    return { w, at: next(), next }
  })
  for (let n = 0; n < trace.runs; n++) {
    let earliest = queues[0]
    for (const row of queues) if (row.at < earliest.at) earliest = row
    yield earliest
    earliest.at = earliest.next()
  }
}

function percentiles(samples) {
  samples.sort()
  return Object.fromEntries(
    [50, 95, 99].map((p) => [`p${p}`, samples[Math.ceil((samples.length * p) / 100) - 1] ?? null]),
  )
}

function model(data, name, trace) {
  const d = data.deployments[name],
    b = data.basis
  const { runs, capacity, busy, remaining, down, up, to, from } = trace
  const windowSuccesses = [0, 0]
  const split = Date.parse(data.ledger.windows[0].to)
  const available = Array(b.peakSlots).fill(from)
  const stages = ["before", "outage", "after"].map((phase, i) => ({
    phase,
    elapsedMs: [down - from, up - down, to - up][i],
    warmed: 0,
    platformFailures: 0,
    completed: 0,
    cleanupBeyondWindow: 0,
    counts: {},
    requests: 0,
  }))
  let activeMs = 0,
    failedMs = 0,
    failedMicros = 0,
    warmStarts = 0
  const usage = {
    vcpu_ms: { units: 0, micros: 0 },
    mib_ms: { units: 0, micros: 0 },
    run_ms: { units: 0, micros: 0 },
    cleanup_ms: { units: 0, micros: 0 },
    wait_ms: { units: 0, micros: 0 },
    setup_cleanup_ms: { units: 0, micros: 0 },
  }
  const delays = new Float64Array(runs),
    warmByClass = new Map()
  let position = 0
  for (const { w, at } of arrivals(data.workload, trace)) {
    const phase = at < down ? 0 : at < up ? 1 : 2
    const stage = stages[phase]
    const slots = phase === 1 ? Math.min(b.peakSlots, remaining) : b.peakSlots
    let slot = 0,
      start = Number.POSITIVE_INFINITY
    for (let i = 0; i < slots; i++) {
      const candidate = Math.max(available[i], at + d.queueMs)
      if (candidate < start) {
        slot = i
        start = candidate
      }
    }
    const warm = slot < d.warmCap
    const setup = warm ? d.warmStartMs : d.coldStartMs
    const ms = setup + w.durationMs + w.cleanupMs
    available[slot] = start + ms
    if (warm) {
      warmStarts++
      stage.warmed++
      warmByClass.set(w, (warmByClass.get(w) ?? 0) + 1)
    }
    delays[position++] = start - at
    stage.requests++
    stage.counts[w.kind] = (stage.counts[w.kind] ?? 0) + 1
    if (w.kind === "platformFailure") stage.platformFailures++
    if (available[slot] >= to) stage.cleanupBeyondWindow++
    else stages[available[slot] < down ? 0 : available[slot] < up ? 1 : 2].completed++
    if (available[slot] < to && ["short", "io", "long"].includes(w.kind))
      windowSuccesses[available[slot] < split ? 0 : 1]++
    usage.wait_ms.units += start - at
    check(Number.isSafeInteger(usage.wait_ms.units), "wait time exceeds integer precision")
  }
  // The per-attempt rate depends on the class and its warm/cold assignment.
  // Round a single attempt first, then multiply by identical assignments.
  for (const w of data.workload) {
    const run = computeCost(d, w, w.durationMs)
    const warm = warmByClass.get(w) ?? 0
    for (const [count, setup] of [
      [warm, d.warmStartMs],
      [w.count - warm, d.coldStartMs],
    ]) {
      if (!count) continue
      const ms = setup + w.durationMs + w.cleanupMs
      const cost = computeCost(d, w, ms)
      const add = (meter, units, micros = 0) => {
        const row = usage[meter]
        row.units = sum(row.units, product(count, units))
        row.micros = sum(row.micros, product(count, micros))
      }
      activeMs = sum(activeMs, product(count, ms))
      add("vcpu_ms", w.durationMs * w.cpus, run.cpu)
      add("mib_ms", w.durationMs * w.memoryMB, run.memory)
      add("setup_cleanup_ms", setup + w.cleanupMs, cost.total - run.total)
      add("run_ms", w.durationMs)
      add("cleanup_ms", w.cleanupMs)
      if (!["short", "io", "long"].includes(w.kind)) {
        failedMs = sum(failedMs, product(count, ms))
        failedMicros = sum(failedMicros, product(count, cost.total))
      }
    }
  }
  check(activeMs <= capacity, `${name} exceeds capacity including startup`)
  // The paid footprint includes the reserve in the second domain.
  // A per-use purchase has no reserved idle hours unless explicitly priced.
  const fleetMs = product(sum(...data.drill.domainSlots), to - from)
  const paidMs = d.capacityMicros ? Math.max(capacity, fleetMs) : capacity
  const capacityShare = (ms) => (ms === 0 ? 0 : portion(d.capacityMicros, 0, paidMs, 0, ms))
  const occupied = capacityShare(activeMs)
  const warmMicros = product(d.warmCap, d.warmSlotMicros)
  usage.allocated_slot_ms = { units: activeMs, micros: occupied }
  usage.idle_ms = {
    units: d.capacityMicros ? paidMs - activeMs : 0,
    micros: sum(d.capacityMicros - occupied, warmMicros),
  }
  for (const k of [...fixedMeters, ...variableMeters]) usage[k] = d.meters[k]
  for (const k of laborMeters)
    usage[k] = { units: d.meters[k], micros: ratio(d.meters[k], d.hourlyMicros, hour) }
  const amounts = (keys) => sum(...keys.map((k) => usage[k].micros))
  const fixedMicros = sum(d.capacityMicros, warmMicros, amounts(fixedMeters), amounts(laborMeters))
  const incrementalComputeMicros = amounts(["vcpu_ms", "mib_ms", "setup_cleanup_ms"])
  const variableMicros = sum(incrementalComputeMicros, amounts(variableMeters))
  check(sum(fixedMicros, variableMicros) === amounts(meters), "inconsistent meter total")
  const operationsMs = sum(...laborMeters.map((k) => usage[k].units))
  const successes = sum(...windowSuccesses)
  const sample = {
    runs,
    successes,
    activeWorkspaceDays: b.activeWorkspaceDays,
    operationsMs,
    fixedMicros,
    variableMicros,
    coldStartMs: d.coldStartMs,
    queueMs: usage.wait_ms.units / runs,
    utilization: busy / capacity,
    ...(b.revenueMicros === null ? {} : { revenueMicros: b.revenueMicros }),
  }
  const breakdown = {
    allocatedCapacityMicros: occupied,
    idleCapacityMicros: d.capacityMicros - occupied,
    warmPoolMicros: warmMicros,
    incrementalComputeMicros,
    storageAndBackupMicros: amounts(fixedMeters.slice(0, 3)),
    controlPlaneMicros: amounts(["database", "monitoring"]),
    networkAndServicesMicros: amounts(variableMeters),
    laborMicros: amounts(laborMeters),
  }
  let offset = 0
  return {
    sample,
    usage,
    breakdown,
    warmStarts,
    activeMs,
    standbyIncludedMicros: capacityShare(paidMs - capacity),
    lastCleanupAt: Math.max(...available),
    windowSuccesses,
    failedAttempts: runs - trace.successes,
    failureCostIncludedMicros: sum(failedMicros, capacityShare(failedMs)),
    stages: stages.map(({ warmed, ...stage }) => {
      const queue = delays.subarray(offset, offset + stage.requests)
      offset += stage.requests
      return {
        ...stage,
        completedPerHour: (stage.completed * hour) / stage.elapsedMs,
        arrivalsPerHour: (queue.length * hour) / stage.elapsedMs,
        queueMs: percentiles(queue),
        coldStartMs: percentiles(stage.requests > warmed ? [d.coldStartMs] : []),
        warmStartMs: percentiles(warmed ? [d.warmStartMs] : []),
      }
    }),
  }
}

function sensitivity(sample, activeMs, trace) {
  return Object.fromEntries(
    [
      ["low", 0.2],
      ["routine", sample.utilization],
      ["peak", 1],
    ].map(([load, u]) => {
      // Keep the mix, success rate and warm-hit share constant. At peak even
      // the setup time may need spare slots, so report infeasible projections.
      const scale = u / sample.utilization
      const totalMicros = sum(
        sample.fixedMicros,
        ratio(
          sample.variableMicros,
          load === "routine"
            ? trace.busy
            : load === "low"
              ? Math.round(trace.capacity / 5)
              : trace.capacity,
          trace.busy,
        ),
      )
      return [
        load,
        {
          utilization: u,
          totalMicros,
          costPerSuccess: sample.successes ? totalMicros / (sample.successes * scale) : null,
          grossMargin: sample.revenueMicros ? 1 - totalMicros / (sample.revenueMicros * scale) : null,
          fitsSlotTime: activeMs * scale <= trace.capacity,
        },
      ]
    }),
  )
}

function crossover(owned, purchased, result) {
  const fixed = owned.fixedMicros - purchased.fixedMicros
  const savings = purchased.variableMicros - owned.variableMicros
  if (!savings)
    return {
      utilization: null,
      relation: fixed === 0 ? "identical" : fixed > 0 ? "thirdPartyLower" : "ownedLower",
    }
  const u =
    savings > 0 && fixed >= 0 ? result.breakEvenUtilization : (owned.utilization * fixed) / savings
  if (u <= 0 || u > 1)
    return {
      utilization: null,
      relation: fixed - savings / owned.utilization > 0 ? "thirdPartyLower" : "ownedLower",
    }
  return { utilization: u, relation: savings > 0 ? "ownedLowerAbove" : "ownedLowerBelow" }
}

function drillReport(data, t, models) {
  const recoveryPointLossMs = t.down - t.point,
    recoveryMs = t.up - t.down
  const remaining = t.remaining
  const published = data.basis.peakSlots
  const allStages = names.flatMap((k) => models[k].stages)
  const pauses = ["admission", "storage", "isolation", "capacity", "recovery", "settlement"]
  // Only exercise the pure policy. These fixture references never go to a
  // scheduler, and no approval or billing artifact is emitted.
  const fixture = {
    validUntil: new Date(t.to).toISOString(),
    imageDigest: "scenario",
    failureDomains: ["a", "b"],
    unresolvedBlockers: 0,
    settlementWindows: ["first", "second"],
    ...Object.fromEntries(
      [
        "isolationReview",
        "storageReview",
        "networkReview",
        "previewReview",
        "cacheReview",
        "imageProvenance",
        "keyRevocation",
        "capacityDrill",
        "failoverDrill",
        "restoreDrill",
        "signedOffBy",
      ].map((k) => [k, "simulation"]),
    ),
  }
  const policy = { isolation: "hardware", imageDigest: fixture.imageDigest }
  const pauseReplay = pauses.map((gate) => {
    let paused = false
    try {
      admission(policy, [gate], fixture, t.down)
    } catch (e) {
      if (!["admission_paused", "shared_unverified"].includes(e.code)) throw e
      paused = true
    }
    admission(policy, [], fixture, t.up)
    return { gate, paused, resumed: true }
  })
  return {
    ...data.drill,
    mode: "simulation",
    observationMs: t.to - t.from,
    recoveryPointLossMs,
    recoveryMs,
    survivingSlots: remaining,
    spareSlots: remaining - published,
    pauseReplay,
    checks: {
      duration: t.to - t.from >= 72 * hour,
      capacity: Math.min(...data.drill.domainSlots) >= published,
      recoveryPoint: recoveryPointLossMs <= Math.min(300000, data.basis.rpoMs),
      recoveryTime: recoveryMs <= Math.min(900000, data.basis.rtoMs),
      allPhasesSampled: allStages.every((s) => s.requests > 0),
      pauses: pauseReplay.every((s) => s.paused && s.resumed),
      cleanCompletions: names.every((k) => models[k].sample.successes === t.successes),
      drainedAfterTenMinutes: names.every((k) => models[k].lastCleanupAt <= t.to + 600000),
      nonFaultFailures: names.every((k) => {
        const stages = models[k].stages.filter((s) => s.phase !== "outage")
        const eligible = stages.reduce(
          (n, s) =>
            n +
            s.requests -
            (s.counts.expectedFailure ?? 0) -
            (s.counts.timeout ?? 0) -
            (s.counts.cancel ?? 0),
          0,
        )
        return eligible > 0 && stages.reduce((n, s) => n + s.platformFailures, 0) * 1000 < eligible
      }),
    },
  }
}

// The independent inventory, success counts and invoice remain in the
// comparison input. An export supplies observations only.
function attachSnapshot(data, snapshot) {
  fields(snapshot, "snapshot", [
    "format",
    "deploymentId",
    "poolId",
    "organizationId",
    "projectId",
    "readAt",
    "windows",
    "entries",
  ])
  check(snapshot.format === "sandbox.ledger.v1", "unsupported ledger format")
  instant(snapshot.readAt, "readAt")
  fields(data.ledger, "ledger", ["deployment", "windows", "entries", "origin"])
  const { origin, ...ledger } = data.ledger
  fields(origin, "ledger.origin", ["deploymentId", "poolId"])
  for (const key of ["deploymentId", "poolId", "organizationId", "projectId"]) {
    id(snapshot[key], key)
    const expected = key === "deploymentId" || key === "poolId" ? origin[key] : data[key]
    check(snapshot[key] === expected, `ledger ${key} mismatch`)
  }
  rows(ledger.entries, "ledger.entries", 0, 0)
  rows(ledger.windows, "ledger.windows", 2, 2)
  rows(snapshot.windows, "snapshot.windows", 2, 2)
  for (const [i, w] of snapshot.windows.entries()) {
    fields(w, "snapshot window", ["from", "to", "successes"])
    integer(w.successes, "snapshot successes")
    check(w.from === ledger.windows[i].from && w.to === ledger.windows[i].to, "ledger window mismatch")
  }
  return { ...data, ledger: { ...ledger, entries: snapshot.entries } }
}

export function compare(input, snapshot, streamDir, onDifference) {
  const stream = streamDir !== undefined
  check(!stream || snapshot === undefined, "select one ledger input")
  const data = snapshot === undefined ? input : attachSnapshot(input, snapshot)
  const span = validate(data, stream)
  const t = timeline(data, span)
  const blockers = []
  if (data.source !== "reported") blockers.push("synthetic assumptions")
  if (!data.basis.workloadRef) blockers.push("missing workload evidence")
  if (data.basis.revenueMicros !== null && !data.basis.revenueRef)
    blockers.push("unverified revenue assumption")
  const models = Object.fromEntries(names.map((name) => [name, model(data, name, t)]))
  const deployments = {}
  const crossovers = {}
  for (const name of names) {
    const m = models[name],
      d = data.deployments[name]
    const result = compareDeployment(m.sample, models.thirdParty.sample)
    if (name !== "thirdParty") crossovers[name] = crossover(m.sample, models.thirdParty.sample, result)
    const refs = { pricing: d.pricingRef, labor: d.laborRef, latency: d.latencyRef }
    for (const [k, v] of Object.entries(refs)) if (!v) blockers.push(`${name} missing ${k} evidence`)
    deployments[name] = {
      ...m,
      ...result.owned,
      refs,
      warmCap: d.warmCap,
      sensitivity: sensitivity(m.sample, m.activeMs, t),
      priceSensitivity: Object.fromEntries(
        ["laborMicros", "incrementalComputeMicros"].map((k) => {
          const share = m.breakdown[k]
          const other = result.owned.totalMicros - share
          return [
            k,
            {
              minus20TotalMicros: sum(other, ratio(share, 4, 5)),
              plus20TotalMicros: sum(other, ratio(share, 6, 5)),
            },
          ]
        }),
      ),
    }
  }
  const ledger = stream
    ? streamReport(data, streamDir, blockers, onDifference)
    : ledgerReport(data, t, blockers)
  if (snapshot !== undefined) {
    ledger.origin = { ...input.ledger.origin, readAt: snapshot.readAt }
    if (snapshot.readAt < snapshot.windows[1].to) blockers.push("ledger window still open")
    if (snapshot.entries.some((entry) => entry.recordedAt > snapshot.readAt))
      blockers.push("ledger posting after snapshot")
    for (const [i, w] of ledger.windows.entries()) {
      w.observedSuccesses = snapshot.windows[i].successes
      if (w.observedSuccesses !== w.successes)
        blockers.push(`ledger.windows[${i}] success count mismatch`)
    }
  }
  const selected = deployments[ledger.deployment]
  const differences = meters.flatMap((meter) => {
    const delta = (ledger.combined.byMeter[meter] ?? 0) - selected.usage[meter].micros
    const units = encodeUnitTotal(
      meter,
      BigInt(ledger.combined.units[meter] ?? 0) - BigInt(selected.usage[meter].units),
    )
    return delta || units ? [{ meter, deltaMicros: delta, deltaUnits: units }] : []
  })
  if (differences.length) blockers.push("ledger differs from deployment model")
  if (ledger.windows.some((w, i) => w.successes !== selected.windowSuccesses[i]))
    blockers.push("success count mismatch")
  const drill = drillReport(data, t, models)
  for (const [key, passed] of Object.entries(drill.checks)) if (!passed) blockers.push(`drill.${key}`)
  return {
    version: data.version,
    source: data.source,
    currency: data.currency,
    organizationId: data.organizationId,
    projectId: data.projectId,
    basis: data.basis,
    workload: data.workload,
    runs: t.runs,
    cleanSuccesses: selected.sample.successes,
    referenceUtilization: t.busy / t.capacity,
    deployments,
    crossovers,
    ledger,
    ledgerMinusModel: differences,
    drill,
    gates: {
      blockers,
      readyForReview: !blockers.length,
      costsProven: false,
      settled: false,
      billingAuthorized: false,
      platformVerified: false,
    },
  }
}

function assumptions(name, length) {
  const purchased = name === "thirdParty",
    warm = name === "cappedWarm"
  const pair = (units, micros) => ({ units, micros })
  return {
    capacityMicros: purchased ? 0 : 44_000_000,
    warmCap: warm ? 2 : 0,
    warmSlotMicros: warm ? 2_000_000 : 0,
    coldStartMs: purchased ? 1800 : 3000,
    warmStartMs: 150,
    queueMs: purchased ? 350 : warm ? 150 : 550,
    cpuSecondMicros: purchased ? 120 : 10,
    gibSecondMicros: purchased ? 20 : 3,
    hourlyMicros: 25_000_000,
    pricingRef: null,
    laborRef: null,
    latencyRef: null,
    meters: {
      volume_byte_ms: pair(8 * 1024 * 1024 * length, 1_500_000),
      snapshot_byte_ms: pair(4 * 1024 * 1024 * length, 700_000),
      replica_byte_ms: pair(8 * 1024 * 1024 * length, 1_000_000),
      database: pair(1, 2_000_000),
      monitoring: pair(1, 500_001),
      network_in_bytes: pair(2_000_000_000, 20_000),
      network_out_bytes: pair(4_000_000_000, purchased ? 500_000 : 250_000),
      object_requests: pair(6060, 110_000),
      identity: pair(2020, 100_000),
      operations_ms: purchased ? hour / 2 : hour,
      support_ms: hour / 4,
      backup_drill_ms: hour / 4,
    },
  }
}

// Only the example generator constructs a synthetic ledger. Imported ledgers
// and independent window inventories are never reconstructed from the model.
export function example() {
  const start = Date.UTC(2026, 0, 1),
    length = 72 * hour
  const at = (ms) => new Date(start + ms).toISOString()
  const data = {
    version: 1,
    source: "synthetic",
    organizationId: "demo-org",
    projectId: "demo-project",
    currency: "USD",
    basis: {
      region: "scenario-a",
      isolation: "hardware",
      retentionDays: 7,
      peakSlots: 6,
      rpoMs: 300000,
      rtoMs: 900000,
      activeWorkspaceDays: 60,
      revenueMicros: 210_000_000,
      workloadRef: null,
      revenueRef: null,
    },
    workload: [
      ["short", 1200, 30],
      ["io", 500, 120],
      ["long", 200, 3600],
      ["expectedFailure", 100, 60],
      ["timeout", 8, 180],
      ["cancel", 12, 15],
    ].map(([kind, count, seconds]) => ({
      kind,
      count,
      durationMs: seconds * 1000,
      cleanupMs: 1000,
      cpus: 1,
      memoryMB: 512,
    })),
    deployments: Object.fromEntries(names.map((k) => [k, assumptions(k, length)])),
    budget: {
      softLimitMicros: 80_000_000,
      hardLimitMicros: 100_000_000,
      reservedMicros: 5_000_000,
      cpus: 1,
      memoryMB: 512,
      timeoutSeconds: 300,
    },
    drill: {
      domainSlots: [6, 6],
      failedDomain: 0,
      unavailableAt: at(36 * hour),
      restoredAt: at(36 * hour + 720000),
      recoveryPointAt: at(36 * hour - 180000),
    },
    ledger: {
      deployment: "zeroWarm",
      entries: [],
      windows: [0, 1].map((i) => ({
        from: at((i * length) / 2),
        to: at(((i + 1) * length) / 2),
        successes: [949, 951][i],
        expectedEntries: [],
        infrastructureMicros: [48_622_277, 48_622_280][i],
        expectedRejectedMicros: [500, 0][i],
        inventoryRef: null,
        infrastructureRef: null,
        rejectedRef: null,
        successRef: null,
      })),
    },
  }
  const { entries, windows } = data.ledger
  const trace = timeline(data, validate(data))
  const { usage } = model(data, "zeroWarm", trace)
  const first = at(0),
    last = at(length),
    late = at(length + 60000)
  function post(entryId, meter, measurement, from = first, to = last, details = {}) {
    entries.push({
      entryId,
      meter,
      resourceId: "pool",
      rule: "scenario-v1",
      evidence: `ref-${entryId}`,
      startAt: from,
      endAt: to,
      recordedAt: to,
      disposition: "confirmed",
      ...measurement,
      ...details,
    })
  }
  for (const meter of meters) {
    if (meter === "monitoring") continue
    for (const [i, w] of windows.entries()) {
      const slice = (value) => portion(value, 0, length, (i * length) / 2, ((i + 1) * length) / 2)
      const key = `${meter}-${i}`
      w.expectedEntries.push(key)
      post(
        key,
        meter,
        { units: slice(usage[meter].units), micros: slice(usage[meter].micros) },
        w.from,
        w.to,
      )
    }
  }
  const previous = { units: 1, micros: 500_999 }
  post("initial", "monitoring", previous)
  post("undo", "monitoring", previous, first, last, {
    disposition: "reversal",
    reverses: "initial",
    recordedAt: late,
  })
  post("replacement", "monitoring", usage.monitoring, first, last, {
    corrects: "initial",
    recordedAt: late,
  })
  for (const w of windows) w.expectedEntries.push("initial", "undo", "replacement")
  post("excluded", "object_requests", { units: 5, micros: 500 }, at(hour), at(2 * hour), {
    disposition: "rejected",
  })
  windows[0].expectedEntries.push("excluded")
  post("investigate", "run_ms", { units: null, micros: null }, at(40 * hour), at(41 * hour), {
    runId: "interrupted",
    resourceId: "interrupted",
    disposition: "unknown",
  })
  windows[1].expectedEntries.push("investigate")
  entries.push(
    { ...entries[0], recordedAt: late },
    { ...entries[0], entryId: "second-delivery", recordedAt: late },
  )
  return data
}

// In valid JSON each unquoted colon introduces exactly one object member.
// JSON.parse keeps only the last value of a repeated name, even across escapes.
function rawMemberCount(json) {
  let count = 0
  let quoted = false
  for (let i = 0; i < json.length; i++) {
    if (json[i] === "\\") i++
    else if (json[i] === '"') quoted = !quoted
    else if (!quoted && json[i] === ":") count++
  }
  return count
}

function input(file, limitMiB) {
  const limit = limitMiB * MiB
  let fd, json, data
  let members = 0
  try {
    fd = file === "-" ? 0 : openSync(file, "r")
    if (fd !== 0) check(fstatSync(fd).isFile(), "expected a regular JSON file")
    const buf = Buffer.alloc(limit + 1)
    let used = 0
    while (used < buf.length) {
      const count = readSync(fd, buf, used, buf.length - used)
      if (!count) break
      used += count
    }
    check(used <= limit, "JSON input exceeds size limit")
    json = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, used))
    data = JSON.parse(json, (_key, value, context) => {
      if (typeof value === "number")
        check(/^(0|[1-9][0-9]*)$/.test(context.source) && Number.isSafeInteger(value), "invalid integer")
      if (value !== null && typeof value === "object" && !Array.isArray(value))
        members += Object.keys(value).length
      return value
    })
  } catch {
    throw new Error(`expected readable UTF-8 JSON of at most ${limitMiB} MiB`)
  } finally {
    if (fd > 0) closeSync(fd)
  }
  check(members === rawMemberCount(json), "duplicate JSON key")
  return data
}

function runComparison(data, values) {
  const { ledger, streams, differences } = values
  if (!differences)
    return compare(data, ledger === undefined ? undefined : input(ledger, ledgerLimitMiB), streams)
  const temp = `${differences}.${randomUUID()}.tmp`
  const fd = openSync(temp, "wx", 0o600)
  try {
    const report = compare(data, undefined, streams, (window, kind, entryId, count) => {
      writeFileSync(fd, `${JSON.stringify({ window, kind, entryId, count })}\n`)
    })
    fsyncSync(fd)
    linkSync(temp, differences)
    return report
  } finally {
    closeSync(fd)
    unlinkSync(temp)
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      ledger: { type: "string" },
      streams: { type: "string" },
      differences: { type: "string" },
      example: { type: "boolean" },
      help: { type: "boolean" },
      strict: { type: "boolean" },
    },
  })
  if (values.help) {
    console.log(
      "node scripts/compare-costs.mjs [--input FILE|- [--ledger FILE|-]] [--strict]\n" +
        "node scripts/compare-costs.mjs --input FILE|- --streams DIR [--differences NEW.ndjson] [--strict]\n" +
        "node scripts/compare-costs.mjs --example\n" +
        `--input up to ${inputLimitMiB} MiB, --ledger up to ${ledgerLimitMiB} MiB, 50,000 deliveries maximum\n` +
        `JSON output up to ${reportLimitMiB} MiB including the final newline`,
    )
    return
  }
  check(
    !(values.example && (values.input !== undefined || values.ledger !== undefined || values.strict)),
    "--example takes no other options",
  )
  check(
    values.streams === undefined ||
      (values.input !== undefined &&
        values.ledger === undefined &&
        values.streams &&
        values.streams !== "-"),
    "--streams requires --input and a directory, without --ledger",
  )
  check(
    values.differences === undefined ||
      (values.streams && values.differences && values.differences !== "-"),
    "--differences requires --streams and a new file",
  )
  check(values.ledger === undefined || values.input !== undefined, "--ledger requires --input")
  check(values.input !== "-" || values.ledger !== "-", "only one input may use stdin")
  const data = values.input === undefined ? example() : input(values.input, inputLimitMiB)
  const report = values.example ? data : runComparison(data, values)
  // Keep large inventories compact. Check the complete document before writing any bytes.
  let json = JSON.stringify(report)
  if (Buffer.byteLength(json) < MiB) json = JSON.stringify(report, null, 2)
  check(Buffer.byteLength(json) + 1 <= reportLimitMiB * MiB, `costs.json exceeds ${reportLimitMiB} MiB`)
  console.log(json)
  if (values.strict && !report.gates.readyForReview) process.exitCode = 2
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main()
  } catch (error) {
    console.error("Cost comparison failed.", error.code ?? error.message)
    process.exitCode = 1
  }
}
