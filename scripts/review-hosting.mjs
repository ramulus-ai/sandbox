// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, createPublicKey, verify } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { replayStreams } from "./ledger-stream.mjs"
import { adjustments, measurementKey } from "./settlement.mjs"

const roles = ["security", "capacity", "recovery", "settlement"]
const gates = ["admission", "storage", "isolation", "capacity", "recovery", "settlement"]
const documents = [...roles, "controls", "costs"]
const hour = 3600000
function check(value) {
  if (!value) throw new Error("invalid evidence")
}
function number(n, min = 0) {
  check(Number.isSafeInteger(n) && n >= min)
  return n
}
function id(s) {
  check(typeof s === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(s))
  return s
}
function unique(values) {
  check(Array.isArray(values) && new Set(values).size === values.length)
}
function exact(obj, keys) {
  check(obj && typeof obj === "object" && !Array.isArray(obj))
  check(isDeepStrictEqual(Object.keys(obj).sort(), [...keys].sort()))
}
function required(obj, names) {
  for (const k of names) check(obj[k] === true)
}
function empty(a) {
  check(Array.isArray(a) && a.length === 0)
}
function time(s, min = 0, max = Infinity) {
  const ms = Date.parse(s)
  check(ms >= min && ms <= max && new Date(ms).toISOString() === s)
  return ms
}

// Use a read-only snapshot. Never follow paths supplied by evidence.
function read(path, limitMiB = 16) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limitMiB * 1024 * 1024)
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset)
      if (!n) break
      offset += n
    }
    check(offset === stat.size)
    const data = bytes.subarray(0, offset)
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data).trim()
    const obj = JSON.parse(text)
    // Reject duplicate property names and ambiguous numeric encodings.
    check(text === JSON.stringify(obj) || text === JSON.stringify(obj, null, 2))
    return { obj, hash: createHash("sha256").update(data).digest("hex") }
  } finally {
    closeSync(fd)
  }
}

function target(t, now) {
  exact(t, [
    "version",
    "organizationId",
    "projectId",
    "region",
    "environment",
    "generation",
    "scopeRef",
    "revision",
    "buildDigest",
    "imageDigest",
    "domains",
    "peakSlots",
    "retentionDays",
    "workloadRef",
    "currency",
    "deployment",
    "since",
    "expires",
    "contributors",
    "operators",
    "reviewers",
    ...(Object.hasOwn(t, "origin") ? ["origin"] : []),
  ])
  if (Object.hasOwn(t, "origin")) {
    exact(t.origin, ["deploymentId", "poolId"])
    id(t.origin.deploymentId)
    id(t.origin.poolId)
  }
  check(t.version === 1 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id(t.revision)))
  for (const d of [t.buildDigest, t.imageDigest]) check(/^sha256:[0-9a-f]{64}$/.test(id(d)))
  for (const k of [
    "organizationId",
    "projectId",
    "region",
    "environment",
    "generation",
    "scopeRef",
    "workloadRef",
  ])
    id(t[k])
  check(/^[A-Z]{3}$/.test(id(t.currency)) && ["zeroWarm", "cappedWarm"].includes(t.deployment))
  number(t.peakSlots, 1)
  number(t.retentionDays)
  const since = time(t.since, 0, now)
  time(t.expires, now + 1, since + 90 * 24 * hour)
  for (const list of [t.domains, t.contributors, t.operators]) {
    check(Array.isArray(list) && list.length)
    unique(list.map((x) => id(x).toLowerCase()))
  }
  check(t.domains.length === 2)
  exact(t.reviewers, roles)
  const people = [],
    keys = []
  for (const role of roles) {
    const reviewer = t.reviewers[role]
    exact(reviewer, ["person", "publicKey"])
    people.push(id(reviewer.person).toLowerCase())
    const key = Buffer.from(id(reviewer.publicKey), "base64url")
    check(key.length === 32 && key.toString("base64url") === reviewer.publicKey)
    keys.push(reviewer.publicKey)
  }
  unique(people)
  unique(keys)
  check(![...t.operators, ...t.contributors].some((p) => p.toLowerCase() === people[0]))
  return since
}

function record(doc, digest, t, since, now, keys) {
  exact(doc, [
    "target",
    "source",
    "from",
    "to",
    "operator",
    "commandRef",
    "toolVersion",
    "samplesRef",
    "risks",
    "rollbackRef",
    "failures",
    "unrun",
    ...keys,
  ])
  check(doc.target === digest && doc.source === "observed" && t.operators.includes(doc.operator))
  for (const k of ["commandRef", "toolVersion", "samplesRef", "rollbackRef"]) id(doc[k])
  unique(doc.risks)
  doc.risks.forEach(id)
  empty(doc.failures)
  empty(doc.unrun)
  const start = time(doc.from, since, now)
  return { start, end: time(doc.to, start + 1, now) }
}
function security(d, { start, end }) {
  const checks = [
    "hardwarePerAttempt",
    "hostileTenants",
    "noWeakFallback",
    "imageProvenance",
    "hardQuotas",
    "networkDenied",
    "previewSeparated",
    "cacheSeparated",
    "tenantStorageSeparated",
    "independentBackup",
    "independentDeletion",
    "encryptedReadback",
    "singleUseSecrets",
    "revocation",
    "hostMaintenance",
    "cleanupVerified",
    "uncertainReuseDenied",
    "oldWriterFenced",
  ]
  exact(d.checks, checks)
  required(d.checks, checks)
  check(d.openBlockers === 0 && Array.isArray(d.remediations))
  unique(
    d.remediations.map((item) => {
      exact(item, ["issue", "fixed", "retested", "passed"])
      const fixed = time(item.fixed, start, end)
      time(item.retested, fixed + 1, end)
      check(item.passed === true)
      return id(item.issue)
    }),
  )
}
function capacity(d, { start, end }, t) {
  check(Array.isArray(d.hours) && d.hours.length >= 72 && end - start === d.hours.length * hour + 600000)
  check(d.workloadRef === t.workloadRef && d.unexplainedAtTenMinutes === 0 && d.backlogGrowing === false)
  number(d.organizations, 2)
  number(d.nodes, 3)
  let valid = 0n,
    failed = 0n
  for (const [i, h] of d.hours.entries()) {
    exact(h, [
      "from",
      "minSlots",
      "total",
      "valid",
      "platformFailures",
      "expected",
      "injected",
      "unknown",
      "pendingCleanup",
    ])
    time(h.from, start + i * hour, start + i * hour)
    number(h.minSlots, t.peakSlots)
    number(h.pendingCleanup)
    number(h.valid, 1)
    check(number(h.platformFailures) <= h.valid && h.unknown === 0)
    check(
      BigInt(number(h.total)) ===
        BigInt(h.valid) + BigInt(number(h.expected)) + BigInt(number(h.injected)),
    )
    valid += BigInt(h.valid)
    failed += BigInt(h.platformFailures)
  }
  check(failed * 1000n < valid)
  check(!d.hours.slice(1).every((h, i) => h.pendingCleanup > d.hours[i].pendingCleanup))
}
// A write is evidence only after acknowledgement and readback before loss.
// Both recoveries must agree with the same checkpoint, including absences.
function checkWrites(trial, earliest, point, loss) {
  check(Array.isArray(trial.writes) && trial.writes.length > 0)
  let last,
    gap = 0
  const seen = new Set()
  for (const w of trial.writes) {
    exact(w, ["issued", "confirmed", "readback", "sha256", "volumeSha256", "serviceSha256"])
    const issued = time(w.issued, earliest, loss - 1)
    const confirmed = time(w.confirmed, issued, loss - 1)
    time(w.readback, confirmed, loss - 1)
    check(/^[0-9a-f]{64}$/.test(id(w.sha256)) && !seen.has(w.sha256))
    seen.add(w.sha256)
    if (last === undefined) check(confirmed <= point)
    else {
      check(confirmed > last)
      gap = Math.max(gap, confirmed - last)
    }
    last = confirmed
    check(confirmed <= point || issued > point)
    const expected = confirmed <= point ? w.sha256 : ""
    check(w.volumeSha256 === expected && w.serviceSha256 === expected)
  }
  const longest = Math.max(gap, loss - last)
  check(longest <= 60000)
  return longest
}
function recovery(d, { start, end }, t, load) {
  check(
    d.volumeCount === 8 &&
      d.volumeMiB === 512 &&
      d.receipts === 10000 &&
      number(d.maxWriteGapMs, 1) <= 60000,
  )
  id(d.keyRecoveryRef)
  check(Array.isArray(d.trials) && d.trials.length >= 3)
  const domains = new Set()
  const catalogs = new Set()
  const measurements = {
    trials: d.trials.length,
    busyTrials: 0,
    confirmedWrites: 0,
    maxWriteGapMs: 0,
    rpoMs: 0,
    volumeRtoMs: 0,
    serviceRtoMs: 0,
  }
  let previous = Math.max(start, load.start)
  for (const trial of d.trials) {
    const checks = [
      "wholeDomainLost",
      "cleanReplacement",
      "keysRecovered",
      "devicesVerified",
      "leasesVerified",
      "receiptsVerified",
      "filesVerified",
      "pendingHeld",
      "oldWriterDeniedOnReturn",
      "newTaskVerified",
      "noDuplicateStarts",
      "noLostReceipts",
      "noDoubleWrites",
    ]
    exact(trial, [
      "lost",
      "spareSlots",
      "sustainedSlots",
      "busy",
      "point",
      "catalogSha256",
      "writes",
      "loss",
      "fenced",
      "volumeReady",
      "serviceReady",
      "rejoined",
      ...checks,
    ])
    required(trial, checks)
    check(t.domains.includes(trial.lost) && typeof trial.busy === "boolean")
    domains.add(trial.lost)
    number(trial.spareSlots, t.peakSlots)
    number(trial.sustainedSlots, t.peakSlots)
    const loss = time(trial.loss, previous, end)
    const point = time(trial.point, Math.max(previous, loss - 300000), loss)
    check(/^[0-9a-f]{64}$/.test(id(trial.catalogSha256)) && !catalogs.has(trial.catalogSha256))
    catalogs.add(trial.catalogSha256)
    const gap = checkWrites(trial, previous, point, loss)
    measurements.maxWriteGapMs = Math.max(measurements.maxWriteGapMs, gap)
    measurements.confirmedWrites += trial.writes.length
    if (trial.busy) measurements.busyTrials++
    const fenced = time(trial.fenced, loss + 1, end)
    const limit = Math.min(loss + 900000, end)
    const volume = time(trial.volumeReady, fenced + 1, limit)
    const service = time(trial.serviceReady, fenced + 1, limit)
    measurements.rpoMs = Math.max(measurements.rpoMs, loss - point)
    measurements.volumeRtoMs = Math.max(measurements.volumeRtoMs, volume - loss)
    measurements.serviceRtoMs = Math.max(measurements.serviceRtoMs, service - loss)
    previous = time(trial.rejoined, Math.max(volume, service) + 1, Math.min(end, load.end - 600000)) + 1
  }
  check(
    domains.size === 2 && measurements.busyTrials > 0 && measurements.maxWriteGapMs === d.maxWriteGapMs,
  )
  return measurements
}
function controls(d, { start, end }, t) {
  exact(d.gates, gates)
  const events = [],
    refs = []
  for (const gate of gates) {
    const g = d.gates[gate]
    exact(g, [
      "scopeRef",
      "stopRef",
      "resumeRef",
      "paused",
      "denied",
      "resumed",
      "verified",
      "othersUnchanged",
      "recoveryAvailable",
    ])
    check(g.scopeRef === t.scopeRef)
    refs.push(id(g.stopRef), id(g.resumeRef))
    const paused = time(g.paused, start, end)
    const denied = time(g.denied, paused + 1, end)
    const resumed = time(g.resumed, denied + 1, end)
    const verified = time(g.verified, resumed + 1, end)
    required(g, ["othersUnchanged", "recoveryAvailable"])
    events.push({ paused, verified })
  }
  unique(refs)
  events.sort((a, b) => a.paused - b.paused)
  for (let i = 1; i < events.length; i++) check(events[i].paused > events[i - 1].verified)
}
function sameIds(a, b) {
  check(Array.isArray(a) && Array.isArray(b) && a.length === b.length)
  const ids = new Set(a)
  check(ids.size === a.length)
  for (const value of b) check(ids.delete(value))
}

// Rebuild amounts from postings independently of the scheduler's share function.
// Streaming evidence keeps counts instead of an in-memory copy of every ID.
function verifier(w, from, to, stream) {
  const ids = []
  const byMeter = new Map()
  let rejected = 0n
  let sourceCount = 0,
    reversalCount = 0,
    rejectedCount = 0,
    lateCount = 0
  function add(e, { reversed, unresolved }) {
    const start = Date.parse(e.startAt)
    const end = Date.parse(e.endAt)
    if (start >= to || (start === end ? start < from : end <= from)) return
    check(!unresolved)
    if (!stream) ids.push(e.entryId)
    sourceCount++
    if (Date.parse(e.recordedAt) >= to) lateCount++
    if (e.disposition === "reversal") reversalCount++
    if (e.disposition === "reversal" || reversed) return
    const share = (value) => {
      if (start === end) return BigInt(value)
      const until = (t) => (BigInt(value) * BigInt(t - start)) / BigInt(end - start)
      return until(Math.min(to, end)) - until(Math.max(from, start))
    }
    if (e.disposition === "rejected") {
      rejected += share(e.micros)
      rejectedCount++
    } else {
      check(e.disposition === "confirmed")
      const total = byMeter.get(e.meter) ?? { micros: 0n, units: 0n }
      total.micros += share(e.micros)
      total.units += share(e.units)
      byMeter.set(e.meter, total)
    }
  }
  function finish() {
    if (stream) {
      check(w.sourceCount === sourceCount && sourceCount > 0 && w.unknownCount === 0)
      check(
        w.reversalCount === reversalCount &&
          w.rejectedCount === rejectedCount &&
          w.lateCount === lateCount,
      )
    } else sameIds(w.sourceIds, ids)
    check(rejected === BigInt(number(w.rejectedMicros)))
    exact(w.byMeter, [...byMeter.keys()])
    exact(w.units, [...byMeter.keys()])
    let confirmed = 0n
    for (const [meter, total] of byMeter) {
      check(BigInt(number(w.byMeter[meter])) === total.micros)
      // Recompute the encoding from the raw postings, independently of the
      // comparison. An imprecise JSON number must never equal a wide total.
      if (total.units > BigInt(Number.MAX_SAFE_INTEGER)) {
        check(["volume_byte_ms", "snapshot_byte_ms", "replica_byte_ms"].includes(meter))
        check(w.units[meter] === total.units.toString())
      } else check(BigInt(number(w.units[meter])) === total.units)
      confirmed += total.micros
    }
    check(BigInt(number(w.confirmedMicros)) === confirmed)
  }
  return { add, finish }
}

function verifyStreams(pack, t, ledger, model, start, recordedBy) {
  const { windows, combined } = ledger
  const all = [...windows, combined]
  const checks = all.map((w) => verifier(w, time(w.from), time(w.to), true))
  const expected = {
    ...t.origin,
    organizationId: t.organizationId,
    projectId: t.projectId,
    windows: windows.map((w) => ({ from: w.from, to: w.to, inventoryRef: w.evidence.inventory })),
  }
  const replay = replayStreams(pack, expected, Object.keys(model.usage), (entry, state) => {
    time(entry.recordedAt, start, recordedBy)
    for (const check of checks) check.add(entry, state)
  })
  for (const item of checks) item.finish()
  const { header, sources, duplicates, counts, files, differences } = replay
  check(isDeepStrictEqual(ledger.files, files))
  check(header.readAt === ledger.origin.readAt)
  check(
    sources === combined.sourceCount &&
      duplicates === ledger.duplicateCount &&
      ledger.rawDeliveries === sources + duplicates,
  )
  check(!Object.hasOwn(ledger, "sources") && !Object.hasOwn(ledger, "duplicateDeliveries"))
  for (const [i, w] of windows.entries()) {
    check(counts[i] === w.expectedCount && counts[i] === w.sourceCount)
    check(header.windows[i].successes === w.successes)
    check(w.costPerSuccessMicros === (w.successes ? w.confirmedMicros / w.successes : null))
    for (const key of ["missing", "unexpected", "duplicates"])
      check(differences[i][key] === 0 && w.reconciliation[key] === 0)
  }
  const successes = windows[0].successes + windows[1].successes
  check(combined.costPerSuccessMicros === (successes ? combined.confirmedMicros / successes : null))
}

function inlineLedger(ledger, start, recordedBy) {
  const { sources } = ledger
  const entries = new Map()
  const dimensions = new Set()
  for (const entry of sources) {
    id(entry.evidence)
    id(entry.rule)
    id(entry.resourceId)
    id(entry.meter)
    for (const key of ["runId", "attemptId", "reverses", "corrects"])
      if (Object.hasOwn(entry, key)) id(entry[key])
    check(!entry.attemptId || entry.runId)
    time(entry.endAt, time(entry.startAt))
    time(entry.recordedAt, start, recordedBy)
    check(["confirmed", "rejected", "unknown", "reversal"].includes(entry.disposition))
    if (entry.disposition !== "reversal") {
      const key = measurementKey(entry)
      check(!dimensions.has(key))
      dimensions.add(key)
      if (entry.disposition === "unknown") {
        check(entry.micros === null)
        if (entry.units !== null) number(entry.units)
      } else {
        number(entry.units)
        number(entry.micros)
      }
    }
    check(!entries.has(id(entry.entryId)))
    entries.set(entry.entryId, entry)
  }
  const aliases = new Map()
  for (const duplicate of ledger.duplicateDeliveries) {
    exact(duplicate, ["entryId", "canonicalId", "recordedAt"])
    id(duplicate.entryId)
    check(
      entries.has(duplicate.canonicalId) &&
        (!entries.has(duplicate.entryId) || duplicate.entryId === duplicate.canonicalId),
    )
    check(!aliases.has(duplicate.entryId) || aliases.get(duplicate.entryId) === duplicate.canonicalId)
    aliases.set(duplicate.entryId, duplicate.canonicalId)
    time(duplicate.recordedAt, Date.parse(entries.get(duplicate.canonicalId).recordedAt), recordedBy)
  }
  const { reversals, unresolved } = adjustments(entries)
  check(unresolved.size === 0)
  return { entries, reversals }
}
function verifyInline(w, entries, reversals) {
  const v = verifier(w, time(w.from), time(w.to), false)
  for (const e of entries.values()) v.add(e, { reversed: reversals.has(e.entryId) })
  v.finish()
}

// Check independently exported inventories and invoices against the full capture.
// Its simulated drill and arithmetic gates cannot attest to platform observations.
function settlement(d, { start, end }, t, r, hash, pack) {
  const stream = r.version === 2
  check(d.reportHash === hash && d.sameSourceReviewed === true && d.unexplained === 0)
  check(
    (r.version === 1 || (stream && t.origin)) &&
      r.source === "reported" &&
      r.drill.mode === "simulation",
  )
  for (const k of ["organizationId", "projectId", "currency"]) check(r[k] === t[k])
  const { basis, ledger, gates: g } = r
  for (const k of ["region", "peakSlots", "retentionDays", "workloadRef"]) check(basis[k] === t[k])
  check(basis.isolation === "hardware" && number(basis.rpoMs) <= 300000 && number(basis.rtoMs) <= 900000)
  if (basis.revenueMicros !== null) id(basis.revenueRef)
  empty(g.blockers)
  empty(r.ledgerMinusModel)
  check(
    g.readyForReview === true &&
      g.costsProven === false &&
      g.settled === false &&
      g.billingAuthorized === false &&
      g.platformVerified === false,
  )
  for (const name of ["zeroWarm", "cappedWarm", "thirdParty"]) {
    const refs = r.deployments[name].refs
    for (const key of ["pricing", "labor", "latency"]) id(refs[key])
  }
  check(ledger.deployment === t.deployment && ledger.arithmeticBalanced === true)
  const model = r.deployments[t.deployment]
  const { windows, combined, sources } = ledger
  check(
    Array.isArray(windows) && windows.length === 2 && Array.isArray(d.windows) && d.windows.length === 2,
  )
  check(
    windows[0].to === windows[1].from &&
      windows[0].from === combined.from &&
      windows[1].to === combined.to,
  )
  if (!stream)
    check(
      Array.isArray(sources) &&
        ledger.rawDeliveries <= 50000 &&
        Array.isArray(ledger.duplicateDeliveries) &&
        sources.length + ledger.duplicateDeliveries.length === number(ledger.rawDeliveries, 1),
    )
  let recordedBy = end
  if (t.origin) {
    exact(ledger.origin, ["deploymentId", "poolId", "readAt"])
    check(
      ledger.origin.deploymentId === t.origin.deploymentId && ledger.origin.poolId === t.origin.poolId,
    )
    recordedBy = time(ledger.origin.readAt, time(combined.to, start, end), end)
    for (const w of windows) check(w.observedSuccesses === number(w.successes))
  } else {
    check(
      !Object.hasOwn(ledger, "origin") && windows.every((w) => !Object.hasOwn(w, "observedSuccesses")),
    )
  }
  const { entries, reversals } = stream ? {} : inlineLedger(ledger, start, recordedBy)
  if (stream) verifyStreams(pack, t, ledger, model, start, recordedBy)
  const refs = []
  for (const [i, w] of windows.entries()) {
    const invoice = d.windows[i]
    exact(invoice, [
      "from",
      "to",
      "inventory",
      "infrastructure",
      "rejected",
      "successes",
      stream ? "sourceCount" : "sourceIds",
      "invoiceMicros",
      "rejectedMicros",
      "cleanSuccesses",
    ])
    const from = time(w.from, start, end)
    time(w.to, from + 1, end)
    if (!stream) verifyInline(w, entries, reversals)
    const diff = w.reconciliation
    for (const x of stream ? [invoice] : [invoice, diff]) check(x.from === w.from && x.to === w.to)
    for (const key of ["inventory", "infrastructure", "rejected", "successes"]) {
      refs.push(id(invoice[key]))
      check(w.evidence[key] === invoice[key])
    }
    if (!stream)
      for (const list of [
        w.unknown,
        w.duplicateExpectedIds,
        diff.missing,
        diff.unexpected,
        diff.unknown,
      ])
        empty(list)
    check(diff.duplicates === 0 && diff.differenceMicros === 0 && diff.balanced === true)
    check(
      diff.rejectedDifferenceMicros === 0 &&
        w.rejectedMicros === w.expectedRejectedMicros &&
        w.rejectedMicros === invoice.rejectedMicros,
    )
    check(
      number(w.confirmedMicros) === w.infrastructureMicros &&
        w.confirmedMicros === invoice.invoiceMicros,
    )
    check(number(w.successes) === invoice.cleanSuccesses && w.successes === model.windowSuccesses[i])
    if (stream) check(w.sourceCount === invoice.sourceCount)
    else {
      sameIds(w.sourceIds, invoice.sourceIds)
      check(w.sourceIds.length > 0 && w.sourceIds.every((key) => entries.has(key)))
      sameIds(
        w.reversals,
        w.sourceIds.filter((key) => entries.get(key).disposition === "reversal"),
      )
      sameIds(
        w.rejected,
        w.sourceIds.filter((key) => entries.get(key).disposition === "rejected" && !reversals.has(key)),
      )
      sameIds(
        w.late,
        w.sourceIds.filter((key) => entries.get(key).recordedAt >= w.to),
      )
    }
    check(Object.values(w.byMeter).reduce((s, n) => s + number(n), 0) === w.confirmedMicros)
  }
  unique(refs)
  if (!stream) {
    empty(combined.unknown)
    sameIds(
      combined.late,
      combined.sourceIds.filter((key) => entries.get(key).recordedAt >= combined.to),
    )
    sameIds(
      combined.reversals,
      combined.sourceIds.filter((key) => entries.get(key).disposition === "reversal"),
    )
    verifyInline(combined, entries, reversals)
  }
  // Reconstruct the model comparison from the submitted observations.
  // An empty difference list alone cannot establish the allocation basis.
  const usage = model.usage
  for (const key of [
    "vcpu_ms",
    "mib_ms",
    "run_ms",
    "cleanup_ms",
    "setup_cleanup_ms",
    "allocated_slot_ms",
    "idle_ms",
  ])
    check(Object.hasOwn(usage, key))
  for (const meter of Object.keys(combined.byMeter)) check(Object.hasOwn(usage, meter))
  for (const [meter, amount] of Object.entries(usage)) {
    check(amount.units === (combined.units[meter] ?? 0))
    check(number(amount.micros) === (combined.byMeter[meter] ?? 0))
  }
  if (!stream) {
    sameIds(combined.sourceIds, [...entries.keys()])
    sameIds(combined.sourceIds, [...new Set(windows.flatMap((w) => w.sourceIds))])
  }
  for (const key of ["confirmedMicros", "rejectedMicros"])
    check(number(combined[key]) === number(windows[0][key]) + number(windows[1][key]))
  check(combined.confirmedMicros === number(model.totalMicros, 1))
  check(number(r.cleanSuccesses) === windows[0].successes + windows[1].successes)
}

function signature(receipt, role, t, digests, last, now, version) {
  exact(receipt, ["role", "person", "signedAt", "decision", "signature"])
  const { person, publicKey } = t.reviewers[role]
  check(receipt.role === role && receipt.person === person && receipt.decision === "reviewed")
  time(receipt.signedAt, last, now)
  const message = JSON.stringify([
    `sandbox-hosting/v${version}`,
    ...digests,
    role,
    person,
    receipt.signedAt,
    "reviewed",
  ])
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" })
  check(typeof receipt.signature === "string")
  const sig = Buffer.from(receipt.signature, "base64url")
  check(
    sig.length === 64 &&
      sig.toString("base64url") === receipt.signature &&
      verify(null, Buffer.from(message), key, sig),
  )
}

const fields = {
  security: ["checks", "openBlockers", "remediations"],
  capacity: [
    "workloadRef",
    "organizations",
    "nodes",
    "hours",
    "backlogGrowing",
    "unexplainedAtTenMinutes",
  ],
  recovery: ["volumeCount", "volumeMiB", "receipts", "maxWriteGapMs", "keyRecoveryRef", "trials"],
  settlement: ["reportHash", "sameSourceReviewed", "unexplained", "windows"],
  controls: ["gates"],
}

function inspect(targetPath, pack, preflight) {
  const now = Date.now()
  let stage = "target"
  try {
    const { obj: t, hash } = read(targetPath)
    const since = target(t, now)
    stage = "pack"
    check(lstatSync(pack).isDirectory() && realpathSync(pack) !== dirname(realpathSync(targetPath)))
    const names = readdirSync(pack)
    const extra = names.includes("ledger.ndjson") ? ["ledger.ndjson", "inventory.ndjson"] : []
    const expected = preflight ? documents : [...documents, ...roles.map((role) => `review-${role}`)]
    sameIds(names, [...expected.map((key) => `${key}.json`), ...extra])
    const docs = {},
      spans = {},
      digests = [hash]
    for (const name of documents) {
      stage = name
      const doc = read(join(pack, `${name}.json`), name === "costs" ? 96 : 16)
      digests.push(doc.hash)
      docs[name] = doc.obj
      if (name !== "costs") spans[name] = record(doc.obj, hash, t, since, now, fields[name])
    }
    stage = "pack"
    const streamed = extra.length > 0
    check(streamed === (docs.costs.version === 2))
    unique(digests)
    unique(Object.keys(fields).map((name) => docs[name].samplesRef))
    stage = "security"
    security(docs.security, spans.security)
    stage = "capacity"
    capacity(docs.capacity, spans.capacity, t)
    stage = "recovery"
    const measurements = recovery(docs.recovery, spans.recovery, t, spans.capacity)
    stage = "controls"
    controls(docs.controls, spans.controls, t)
    stage = "settlement"
    settlement(docs.settlement, spans.settlement, t, docs.costs, digests.at(-1), pack)
    if (streamed) {
      const { ledger, inventory } = docs.costs.ledger.files
      digests.push(ledger.sha256, inventory.sha256)
      unique(digests)
    }
    if (preflight) {
      // Give reviewers the exact digest order and the independent maxima.
      // No unsigned submission can yield evidenceComplete or a decision.
      return {
        ...result(null, true),
        sha256: Object.fromEntries(
          ["target", ...documents, ...extra].map((key, i) => [key, digests[i]]),
        ),
        measurements: { hours: docs.capacity.hours.length, ...measurements },
      }
    }
    const last = Math.max(...Object.values(spans).map((span) => span.end))
    for (const role of roles) {
      stage = `review-${role}`
      signature(read(join(pack, `${stage}.json`)).obj, role, t, digests, last, now, docs.costs.version)
    }
    return result(null)
  } catch {
    return result(stage, preflight)
  }
}

function result(blockedAt, preflight = false) {
  return {
    blockedAt,
    ...(preflight ? { readyForReview: blockedAt === null } : {}),
    evidenceComplete: !preflight && blockedAt === null,
    operatorDecisionRequired: true,
    signedOff: false,
    hostingEnabled: false,
    billingAuthorized: false,
  }
}

export function review(targetPath, pack) {
  return inspect(targetPath, pack, false)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const preflight = args[0] === "--preflight"
  if (preflight) args.shift()
  const outcome = args.length === 2 ? inspect(args[0], args[1], preflight) : result("usage", preflight)
  console.log(JSON.stringify(outcome))
  process.exitCode = (preflight ? outcome.readyForReview : outcome.evidenceComplete) ? 0 : 2
}
