// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"
import { isDeepStrictEqual, parseArgs } from "node:util"

const hour = 3600000
const lineLimit = 16384
const maxAttempt = 60000
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const normal = new Set(["short", "io", "long"])
const codes = new Set([
  "concurrency_limit",
  "quota_unavailable",
  "memory_pressure",
  "storage_pressure",
  "runner_unavailable",
  "backup_lag",
  "backup_offline",
  "scope_changed",
  "timeout",
  "transport_error",
  "invalid_response",
  "checkpoint_busy",
  "other",
])

class Invalid extends Error {}
function check(ok, reason) {
  if (!ok) throw new Invalid(reason)
}
function count(n, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(n) && n >= 0 && n <= max
}
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function fields(actual, expected, reason) {
  for (const key of Object.keys(expected)) {
    check(isDeepStrictEqual(actual[key], expected[key]), `${reason}_${key}`)
  }
}
function utc(value) {
  const time = typeof value === "string" ? Date.parse(value) : NaN
  check(time > 0 && new Date(time).toISOString() === value, "invalid_utc")
  return time
}

// Pin the file descriptor, cap reads even if the file grows, and hash the original bytes.
function read(path, limit, consume) {
  check(constants.O_NOFOLLOW !== undefined, "unsupported_filesystem")
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd, { bigint: true })
    check(before.isFile() && before.size > 0 && before.size <= limit, "file_type_or_size")
    const buffer = Buffer.alloc(65536)
    const hash = createHash("sha256")
    let remaining = Number(before.size)
    while (remaining) {
      const n = readSync(fd, buffer, 0, Math.min(remaining, buffer.length))
      check(n > 0, "file_changed")
      remaining -= n
      const part = buffer.subarray(0, n)
      hash.update(part)
      consume(part)
    }
    const after = fstatSync(fd, { bigint: true })
    check(before.size === after.size && before.ctimeNs === after.ctimeNs, "file_changed")
    return hash.digest("hex")
  } finally {
    closeSync(fd)
  }
}

function parse(bytes, operations = false) {
  try {
    const text = decoder.decode(bytes)
    const value = JSON.parse(text)
    // JSON.stringify is the journal writer's encoding. For operations allow
    // formatting whitespace while still detecting duplicate keys and lossy numbers.
    const compact = operations
      ? text.replace(/"(?:[^"\\]|\\.)*"|\s+/gu, (s) => (s[0] === '"' ? s : ""))
      : text
    if (object(value) && JSON.stringify(value) === compact) return value
  } catch {
    // Decoder and syntax errors can include input text.
  }
  throw new Invalid(operations ? "operations_json" : "journal_json")
}

export function readJournal(path, onRow) {
  const line = Buffer.alloc(lineLimit)
  let used = 0
  const hash = read(path, 128 * 2 ** 30, (part) => {
    let start = 0
    while (start < part.length) {
      const lf = part.indexOf(10, start)
      const end = lf === -1 ? part.length : lf
      check(used + end - start <= line.length, "line_too_long")
      used += part.copy(line, used, start, end)
      if (lf === -1) break
      onRow(parse(line.subarray(0, used)))
      used = 0
      start = lf + 1
    }
  })
  check(!used, "unterminated_line")
  return hash
}

export function readSummary(path, limit = 2 ** 20) {
  const parts = []
  const hash = read(path, limit, (part) => parts.push(Buffer.from(part)))
  return { hash, value: parse(Buffer.concat(parts), true) }
}

export function compare(path, derived) {
  const { hash, value: o } = readSummary(path)
  // Go's JSON decoder also matches case-insensitive aliases.
  const allowed = new Set([
    "capacity",
    "volumes",
    "minVolumeMiB",
    "receipts",
    "historyBytes",
    "restartMs",
    "hotUs",
    "coldUs",
    "hours",
    "drills",
    "checks",
    "drainSeconds",
    "unexplained",
  ])
  check(
    Object.keys(o).every((k) => allowed.has(k)),
    "operations_fields",
  )
  fields(
    o,
    { capacity: derived.capacity, drainSeconds: derived.drainSeconds, unexplained: 0 },
    "operations_totals",
  )
  check(Array.isArray(o.hours) && o.hours.length === derived.hours.length, "operations_length")
  for (const [index, expected] of derived.hours.entries()) {
    const h = o.hours[index]
    check(object(h) && typeof h.start === "string", "operations_hour")
    // Go can omit trailing fractional zeros. Never truncate nonzero submilliseconds.
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3})0{0,6})?(?:Z|\+00:00)$/.exec(h.start)
    check(match, "operations_start")
    const start = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`
    check(isDeepStrictEqual({ ...h, start }, expected), "operations_hour")
  }
  return hash
}

function histogram() {
  const bins = new Uint32Array(maxAttempt + 1)
  let total = 0
  return {
    add(ms) {
      bins[ms]++
      total++
    },
    result() {
      const result = { count: total, p50: null, p95: null, p99: null }
      let seen = 0
      for (let i = 0; seen < total; i++) {
        seen += bins[i]
        for (const p of [50, 95, 99]) {
          if (seen * 100 >= total * p) result[`p${p}`] ??= i
        }
      }
      return result
    },
  }
}

function phase(plan, index) {
  const n = Math.floor(index / 2)
  const peak = index % 2 === 1
  const end = Math.min(plan.durationMs, (n + 1) * hour)
  const split = end - (plan.rehearsal ? Math.max(5000, end / 12) : 300000)
  const slot = {
    hour: n + 1,
    phase: peak ? "peak" : "steady",
    slots: peak ? plan.capacity : Math.ceil((plan.capacity * 7) / 10),
    start: peak ? split : n * hour,
    end: peak ? end : split,
  }
  return {
    slot,
    admission: histogram(),
    elapsed: histogram(),
    pending: 0,
    fullReads: 0,
    counts: {
      attempts: 0,
      admitted: 0,
      valid: 0,
      failures: 0,
      unknown: 0,
      rejected: 0,
      checkpointBusy: 0,
      expected: 0,
      controls: 0,
      confirmed: 0,
      peakObserved: 0,
      excessRejected: 0,
      excessAccepted: 0,
      holdAttempts: 0,
      cleanupPeak: 0,
    },
  }
}

// Freeze the histograms once the phase closes and the last late result arrives.
function settle(p) {
  if (p.pending || !p.closed || !p.admission) return
  p.counts.admissionMs = p.admission.result()
  p.counts.elapsedMs = p.elapsed.result()
  p.admission = p.elapsed = undefined
}

const checkpointKeys = [
  "checkpointPhase",
  "checkpointPointAgeSeconds",
  "lastCheckpointFailed",
  "checkpointCount",
  "checkpointErrors",
  "checkpointTotalUs",
  "checkpointMaxUs",
]
function delta(a, b) {
  return {
    count: b.checkpointCount - a.checkpointCount,
    errors: b.checkpointErrors - a.checkpointErrors,
    totalUs: b.checkpointTotalUs - a.checkpointTotalUs,
  }
}

function checkpoints() {
  let previous, baseline
  return {
    observe(r) {
      check(
        r.checkpointPhase === null && [false, null].includes(r.lastCheckpointFailed),
        "checkpoint_unhealthy",
      )
      const current = Object.fromEntries(checkpointKeys.map((k) => [k, r[k]]))
      const timing = checkpointKeys.slice(3)
      for (const key of [
        ...timing,
        "checkpointPointAgeSeconds",
        "oldestChangeSeconds",
        "snapshotMaxUs",
        "snapshotCount",
      ]) {
        check(r[key] === null || count(r[key]), "missing_measurement")
      }
      check(
        (r.checkpointErrors ?? 0) <= (r.checkpointCount ?? Infinity) &&
          (r.checkpointMaxUs ?? 0) <= (r.checkpointTotalUs ?? Infinity),
        "checkpoint_counters",
      )
      const complete = timing.every((k) => r[k] !== null)
      const continuous = complete && previous && timing.every((k) => previous[k] !== null)
      if (continuous) {
        check(
          timing.every((k) => r[k] >= previous[k]) && r.checkpointErrors === previous.checkpointErrors,
          "checkpoint_failure_or_reset",
        )
      }
      fields(
        r,
        {
          checkpointReset: continuous ? false : null,
          checkpointDelta: continuous ? delta(previous, current) : null,
        },
        "checkpoint_interval",
      )
      if (!previous && complete) baseline = current
      else if (!continuous) baseline = undefined
      previous = current
    },
    summary() {
      return {
        ...previous,
        checkpointDelta: baseline ? delta(baseline, previous) : null,
        checkpointResets: 0,
        checkpointFailureObserved: false,
      }
    },
  }
}

// Reject spliced fields, including admission or cleanup claims on a refusal.
const labelKeys = "hour phase kind sequence"
const slotKeys = "hour phase slots start end"
const controls =
  "running cleanupPending admissionPaused backupConfigured backupOnline backupErrors oldestChangeSeconds snapshotMaxUs snapshotCount"
const checkpointFields = [...checkpointKeys, "checkpointDelta"].join(" ")
const usageFields = [controls, checkpointFields, "checkpointReset"].join(" ")
const recordFields = {
  begin: "run node capacity imageHash rehearsal durationMs drainMs continuous",
  ready: usageFields,
  started: "offsetMs",
  phaseStart: `${slotKeys} offsetMs`,
  control: `${usageFields} phase hour offsetMs readMs`,
  submit: `${labelKeys} offsetMs`,
  uncertain: `${labelKeys} operation`,
  accepted: `${labelKeys} admissionMs recovered jobHash`,
  result: `${labelKeys} admissionMs recovered elapsedMs serviceMs cleanup outcome status code`,
  phase: `${slotKeys} attempts admitted valid failures unknown rejected checkpointBusy expected controls confirmed peakObserved excessRejected excessAccepted holdAttempts probeRefreshes probeExpirations probeSample probeTimedOut cleanupPeak spanMs confirmedPerSecond admissionMs elapsedMs`,
  end: `${checkpointFields} complete rejected checkpointBusy checkpointResets checkpointFailureObserved valid errors unknown expected observedHours excessAccepted excessRejected clean elapsedMs`,
}
const permitted = new Map(
  Object.entries(recordFields).map(([event, keys]) => [
    event,
    new Set(["event", "row", "utc", ...keys.split(" ")]),
  ]),
)

function workload(index) {
  const n = (index * 7) % 20
  return n < 12 ? "short" : n < 17 ? "io" : n < 19 ? "long" : "expectedFailure"
}

export function replay(rehearsal) {
  const active = new Map()
  const hashes = new Set()
  const phases = []
  const checkpoint = checkpoints()
  const totals = {
    valid: 0,
    errors: 0,
    unknown: 0,
    expected: 0,
    rejected: 0,
    checkpointBusy: 0,
    excessAccepted: 0,
    excessRejected: 0,
  }
  let state = "begin",
    plan,
    origin,
    current,
    lastDrain
  let row = 0,
    time = 0,
    offset = 0,
    sequence = 0,
    mix = 0,
    injected = 0,
    summaries = 0
  let lastControl,
    maxRunning = 0,
    earliest = 0,
    probe,
    priorFull
  let phaseCount,
    deadline,
    readEnd = 0

  function begin(r) {
    check(
      r.event === "begin" &&
        count(r.capacity, 128) &&
        r.capacity > 0 &&
        typeof r.run === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.run) &&
        typeof r.node === "string" &&
        /^v\d+\.\d+\.\d+$/.test(r.node) &&
        typeof r.imageHash === "string" &&
        /^[0-9a-f]{64}$/.test(r.imageHash),
      "invalid_begin",
    )
    check(
      r.continuous === false &&
        r.rehearsal === rehearsal &&
        (rehearsal
          ? count(r.durationMs, 900000) &&
            r.durationMs >= 15000 &&
            r.durationMs % 1000 === 0 &&
            r.drainMs === 15000
          : [24 * hour, 48 * hour].includes(r.durationMs) && r.drainMs === 600000),
      "wrong_profile",
    )
    plan = r
    phaseCount = 2 * Math.ceil(r.durationMs / hour)
    deadline = r.durationMs + r.drainMs
    state = "ready"
  }

  function usage(r) {
    check(
      count(r.running, plan.capacity) &&
        r.cleanupPending === 0 &&
        r.admissionPaused === false &&
        r.backupErrors === 0 &&
        typeof r.backupConfigured === "boolean" &&
        typeof r.backupOnline === "boolean" &&
        (!r.backupConfigured || r.backupOnline),
      "unsafe_control",
    )
    checkpoint.observe(r)
  }

  function position(r, readMs = 0) {
    check(
      count(r.offsetMs, deadline + 90000) && r.offsetMs >= offset && r.offsetMs >= readEnd - 1,
      "offset_order",
    )
    offset = r.offsetMs
    readEnd = offset + readMs
    check(Math.abs(time - origin - offset - readMs) <= 2000, "offset_clock")
  }

  function closePhase() {
    if (!current) return
    const { counts, slot } = current
    check(counts.peakObserved >= slot.slots && (rehearsal || counts.valid > 0), "phase_coverage")
    check(
      lastControl && lastControl.offsetMs + lastControl.readMs + interval() >= slot.end,
      "control_gap",
    )
    if (slot.phase === "peak") check(current.sample && injected === 2, "missing_probe_or_injection")
    current.closed = true
    settle(current)
  }

  function startPhase(r) {
    check(phases.length < phaseCount, "extra_phase")
    closePhase()
    current = phase(plan, phases.length)
    const slot = current.slot
    fields(r, slot, "phase_schedule")
    position(r)
    check(
      offset >= Math.round(slot.start) && offset < slot.end && offset - slot.start <= 6000,
      "phase_start",
    )
    if (slot.phase === "steady") injected = 0
    phases.push(current)
    priorFull = probe = lastControl = undefined
    maxRunning = active.size
  }

  function inPhase(r) {
    check(
      current &&
        r.hour === current.slot.hour &&
        r.phase === current.slot.phase &&
        offset >= Math.round(current.slot.start) &&
        offset <= Math.round(current.slot.end),
      "wrong_phase",
    )
  }

  function interval() {
    // The driver waits after each completed read. Allow one second of scheduling jitter.
    return (current?.slot.phase === "peak" && !current.sample ? 250 : rehearsal ? 1000 : 15000) + 1000
  }

  function control(r) {
    check(count(r.readMs, 6000), "control_duration")
    position(r, r.readMs)
    usage(r)
    if (state === "drain") {
      check(
        r.phase === "drain" &&
          r.hour === undefined &&
          r.running === 0 &&
          offset >= plan.durationMs &&
          (!lastDrain
            ? offset - plan.durationMs <= maxAttempt
            : lastDrain.offsetMs <= deadline &&
              offset - lastDrain.offsetMs - lastDrain.readMs <= interval()),
        "invalid_drain",
      )
      lastDrain = r
      return
    }
    inPhase(r)
    check(r.running <= maxRunning, "impossible_occupancy")
    maxRunning = active.size
    const prior = lastControl ? lastControl.offsetMs + lastControl.readMs : current.slot.start
    check(offset - prior >= -1 && offset - prior <= (lastControl ? interval() : 6000), "control_gap")
    current.counts.peakObserved = Math.max(current.counts.peakObserved, r.running)
    lastControl = r
    const previousFull = priorFull
    priorFull = probe = undefined
    if (
      current.slot.phase !== "peak" ||
      current.sample ||
      r.running !== plan.capacity ||
      active.size !== plan.capacity
    )
      return
    // An asynchronous usage read may straddle other events. Only still-live,
    // acknowledged holds belonging to this peak can support the next probe.
    let oldest = offset
    for (const job of active.values()) {
      if (
        job.p !== current ||
        job.kind !== "hold" ||
        !job.accepted ||
        job.start + job.accepted.admissionMs > offset + 2
      )
        return
      oldest = Math.min(oldest, job.start)
    }
    current.fullReads++
    // The producer snapshots its hold revision before awaiting the read.
    // Admissions in that same rounded millisecond may have missed the snapshot.
    const revision = current.counts.holdAttempts
    probe = { oldest, read: r, sameHolds: previousFull === revision }
    priorFull = revision
  }

  function submit(r) {
    position(r)
    inPhase(r)
    check(r.sequence === ++sequence, "submit_sequence")
    const { kind } = r
    const c = current.counts
    if (kind === "excess") {
      check(probe && !current.sample && active.size === plan.capacity, "unsupported_probe")
      const { read, oldest } = probe
      const age = offset - read.offsetMs
      check(age >= read.readMs - 1 && offset - oldest + Math.max(250, age) <= 6002, "expired_probe")
      current.sample = { age, oldest: offset - oldest, readMs: read.readMs, sameHolds: probe.sameHolds }
      c.controls++
    } else {
      check(active.size < current.slot.slots && time >= earliest, "submission_limit")
      if (current.slot.phase === "peak" && !current.sample) {
        check(kind === "hold", "missing_hold")
        c.controls++
        c.holdAttempts++
      } else {
        const wanted = injected < 2 ? ["timeout", "cancel"][injected++] : workload(mix++)
        check(kind === wanted, "workload_order")
      }
    }
    if (normal.has(kind)) c.valid++
    c.attempts++
    current.pending++
    active.set(sequence, { kind, p: current, start: offset, time, uncertain: false })
    maxRunning = active.size
  }

  function jobEvent(r) {
    const job = active.get(r.sequence)
    check(
      job && r.kind === job.kind && r.phase === job.p.slot.phase && r.hour === job.p.slot.hour,
      "job_identity",
    )
    const c = job.p.counts
    if (r.event === "uncertain") {
      check(!job.accepted && !job.uncertain && r.operation === "start", "uncertain_order")
      job.uncertain = true
      return
    }
    if (r.event === "accepted") {
      check(
        !job.accepted &&
          r.kind !== "excess" &&
          r.recovered === job.uncertain &&
          count(r.admissionMs, maxAttempt) &&
          Math.abs(time - job.time - r.admissionMs) <= 2000 &&
          typeof r.jobHash === "string" &&
          /^[0-9a-f]{64}$/.test(r.jobHash) &&
          !hashes.has(r.jobHash),
        "invalid_acceptance",
      )
      hashes.add(r.jobHash)
      job.accepted = r
      c.admitted++
      return
    }
    check(
      count(r.elapsedMs, maxAttempt) && Math.abs(time - job.time - r.elapsedMs) <= 2000,
      "job_duration",
    )
    check(r.outcome !== "unknown" && r.outcome !== "excessAccepted", "unresolved_or_excess")
    if (job.accepted) {
      check(
        r.cleanup === true &&
          r.recovered === job.uncertain &&
          r.admissionMs === job.accepted.admissionMs &&
          r.elapsedMs >= r.admissionMs &&
          (r.serviceMs === null || count(r.serviceMs)) &&
          r.status === undefined &&
          r.code === undefined &&
          (r.outcome === "matched" || r.outcome === "failure"),
        "invalid_result",
      )
      hashes.delete(job.accepted.jobHash)
    } else {
      check(
        !job.uncertain &&
          r.admissionMs === undefined &&
          r.recovered === undefined &&
          r.cleanup === undefined &&
          r.serviceMs === undefined &&
          codes.has(r.code) &&
          count(r.status, 599) &&
          (r.status === 0 || r.status >= 100) &&
          ![401, 403].includes(r.status) &&
          (r.code !== "checkpoint_busy" || r.status === 429),
        "invalid_refusal",
      )
      if (r.kind === "excess") {
        check(
          r.status === 429 && r.code === "concurrency_limit" && r.outcome === "excessRejected",
          "wrong_excess_rejection",
        )
        c.excessRejected++
      } else if (r.status === 429) {
        check(r.outcome === "rejected", "wrong_rejection")
        c.rejected++
        if (r.code === "checkpoint_busy") c.checkpointBusy++
        earliest = time + 999
      } else check(r.outcome === "failure", "missing_acceptance")
    }
    if (normal.has(job.kind)) {
      if (job.accepted) job.p.admission.add(r.admissionMs)
      job.p.elapsed.add(r.elapsedMs)
      if (r.outcome === "matched") c.confirmed++
      else c.failures++
    } else if (job.kind !== "excess") {
      check(r.outcome === "matched", "failed_special_job")
      if (job.kind !== "hold") c.expected++
    }
    active.delete(r.sequence)
    job.p.pending--
    settle(job.p)
  }

  function summary(r) {
    const p = phases[summaries++]
    check(p && !active.size && phases.length === phaseCount, "summary_order")
    if (summaries === 1) {
      closePhase()
      check(time - origin >= plan.durationMs - 2000, "early_summary")
    }
    const c = p.counts
    const spanMs = Math.round(p.slot.end - p.slot.start)
    fields(
      r,
      { ...p.slot, ...c, spanMs, confirmedPerSecond: (c.confirmed * 1000) / spanMs },
      "phase_counters",
    )
    check(
      (r.probeTimedOut === undefined || r.probeTimedOut === false) &&
        count(r.probeRefreshes) &&
        count(r.probeExpirations) &&
        r.probeRefreshes + r.probeExpirations <= p.fullReads - (p.sample ? 1 : 0),
      "probe_counts",
    )
    if (p.sample) {
      const s = r.probeSample
      check(
        object(s) &&
          Object.keys(s).length === 3 &&
          count(s.oldestHoldMs) &&
          count(s.sampleAgeMs) &&
          Math.abs(s.oldestHoldMs - p.sample.oldest) <= 2 &&
          Math.abs(s.sampleAgeMs - p.sample.age) <= 2 &&
          s.sampleAgeMs >= p.sample.readMs &&
          s.oldestHoldMs + Math.max(250, s.sampleAgeMs) <= 6000 &&
          typeof s.confirmed === "boolean" &&
          (!s.confirmed || (r.probeRefreshes > 0 && p.sample.sameHolds)) &&
          (s.sampleAgeMs <= 250 || s.confirmed) &&
          c.excessRejected === 1,
        "probe_sample",
      )
    } else check(r.probeSample === null, "unexpected_probe")
    for (const key of Object.keys(totals)) totals[key] += c[key === "errors" ? "failures" : key]
    state = summaries === phaseCount ? "drain" : "summaries"
  }

  function finish(r) {
    check(
      lastDrain &&
        lastDrain.offsetMs >= deadline &&
        count(r.elapsedMs, deadline + 90000) &&
        r.elapsedMs >= deadline &&
        r.elapsedMs - lastDrain.offsetMs - lastDrain.readMs <= 2000 &&
        r.elapsedMs >= lastDrain.offsetMs + lastDrain.readMs - 1 &&
        Math.abs(time - origin - r.elapsedMs) <= 2000 &&
        time - origin >= deadline,
      "short_drain",
    )
    check(totals.valid > 0 && totals.errors * 1000 < totals.valid, "error_budget")
    check(rehearsal || mix >= 20, "incomplete_mix")
    fields(
      r,
      { ...totals, ...checkpoint.summary(), complete: true, clean: true, observedHours: phaseCount / 2 },
      "end_counters",
    )
    state = "done"
  }

  return {
    accept(r) {
      check(r.row === ++row, "row_sequence")
      const allowed = permitted.get(r.event)
      check(allowed && Object.keys(r).every((k) => allowed.has(k)), "event_fields")
      const t = utc(r.utc)
      check(t >= time && t <= Date.now(), "clock_order")
      time = t
      if (state === "begin") return begin(r)
      if (state === "ready") {
        check(r.event === "ready" && r.running === 0, "preflight")
        usage(r)
        state = "started"
        return
      }
      if (state === "started") {
        state = "load"
        if (r.event === "started") {
          check(r.offsetMs === undefined || r.offsetMs === 0, "invalid_origin")
          origin = time
          return
        }
        check(rehearsal && r.event === "phaseStart" && count(r.offsetMs), "missing_started")
        origin = time - r.offsetMs
      }
      if (state === "load") {
        if (r.event === "phaseStart") return startPhase(r)
        if (r.event === "submit") {
          submit(r)
          probe = undefined
          return
        }
        probe = undefined
        if (["uncertain", "accepted", "result"].includes(r.event)) return jobEvent(r)
        if (r.event === "control") return control(r)
      }
      if ((state === "load" || state === "summaries") && r.event === "phase") return summary(r)
      if (state === "drain" && r.event === "control") return control(r)
      if (state === "drain" && r.event === "end") return finish(r)
      throw new Invalid("event_order")
    },
    result() {
      check(state === "done", "incomplete_journal")
      const hours = []
      if (!rehearsal) {
        for (let i = 0; i < phases.length; i += 2) {
          const a = phases[i].counts,
            b = phases[i + 1].counts
          hours.push({
            start: new Date(origin + phases[i].slot.start).toISOString(),
            steady: phases[i].slot.slots,
            peak: phases[i + 1].slot.slots,
            peakSeconds: 300,
            excessRejected: b.excessRejected,
            valid: a.valid + b.valid,
            platformErrors: a.failures + b.failures,
            unknown: a.unknown + b.unknown,
            cleanupPending: Math.max(a.cleanupPeak, b.cleanupPeak),
          })
        }
      }
      const drainSeconds = Math.floor(
        (Math.min(lastDrain.offsetMs, time - origin) - plan.durationMs) / 1000,
      )
      return { capacity: plan.capacity, hours, drainSeconds, unexplained: 0, totals }
    },
  }
}

export function audit(path, { rehearsal = false, operations } = {}) {
  let rows = 0,
    sha256 = null,
    source = "samples"
  try {
    check(!rehearsal || !operations, "rehearsal_operations")
    const run = replay(rehearsal)
    sha256 = readJournal(path, (row) => {
      rows++
      run.accept(row)
    })
    const result = run.result()
    source = "operations"
    const operationsSha256 = operations ? compare(operations, result) : undefined
    return {
      ok: true,
      qualifying: !rehearsal,
      rehearsal,
      rows,
      sha256,
      operationsSha256,
      reasons: rehearsal ? ["short_rehearsal"] : [],
      ...result,
    }
  } catch (e) {
    return {
      ok: false,
      qualifying: false,
      rows,
      sha256,
      source,
      reasons: [e instanceof Invalid ? e.message : "read_failed"],
    }
  }
}

if (import.meta.main) {
  let result
  try {
    const { values, positionals, tokens } = parseArgs({
      tokens: true,
      allowPositionals: true,
      options: {
        rehearsal: { type: "boolean" },
        operations: { type: "string" },
        samples: { type: "string" },
      },
    })
    check(tokens.filter((t) => t.kind === "option").length === Object.keys(values).length, "arguments")
    const paths = values.samples === undefined ? positionals : [...positionals, values.samples]
    check(paths.length === 1 && paths[0] && values.operations !== "", "arguments")
    result = audit(paths[0], values)
  } catch {
    result = { ok: false, qualifying: false, reasons: ["arguments"] }
  }
  console.log(JSON.stringify(result))
  if (!result.ok) process.exitCode = 1
}
