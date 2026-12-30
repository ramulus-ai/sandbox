// SPDX-License-Identifier: AGPL-3.0-only

import { isDeepStrictEqual, parseArgs } from "node:util"
import { readJournal, readSummary } from "./audit-soak.mjs"

const hour = 3600000
const special = { timeout: "timed_out", cancel: "canceled", expectedFailure: "failed" }
const durations = ["admissionMs", "queueMs", "executionMs", "elapsedMs"]
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
const count = (n, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= max
class Invalid extends Error {}
function check(ok, reason) {
  if (!ok) throw new Invalid(reason)
}
function match(actual, expected, reason) {
  for (const [k, v] of Object.entries(expected)) check(isDeepStrictEqual(actual[k], v), reason)
}
function utc(s) {
  const v = Date.parse(s)
  check(v > 0 && new Date(v).toISOString() === s, "timestamp")
  return v
}

// Reconstruct the schedule from the requested mode, not the phase summaries.
function phases(duration, capacity, continuous, rehearsal) {
  const slots = []
  for (let start = 0; start < duration; start += hour) {
    const end = Math.min(start + hour, duration)
    const common = { hour: start / hour + 1 }
    const peakAt = continuous ? start : end - (rehearsal ? Math.max(5000, duration / 12) : 300000)
    if (!continuous)
      slots.push({
        ...common,
        phase: "steady",
        start,
        end: peakAt,
        slots: Math.ceil((7 * capacity) / 10),
      })
    slots.push({ ...common, phase: "peak", start: peakAt, end, slots: capacity })
  }
  return slots
}

// Each caller starts the next request as soon as a slot frees. A complete
// journal cannot go silent longer than a request deadline, plus clock and
// scheduling slack. Only a measured identity refresh can extend this window.
function gap(g, until, identityDelay = 0) {
  const distance = until - g.last
  check(distance >= 0 && distance <= 72000 + identityDelay, "submission_gap")
  g.maxGap = Math.max(g.maxGap, distance)
  g.last = until
}

function group(target, index, plan) {
  check(target.index === index && sha(target.projectHash) && sha(target.organizationHash), "scope")
  check(
    /^sha256:[a-f0-9]{64}$/.test(target.image) && ["dedicated", "hardware"].includes(target.isolation),
    "profile",
  )
  if (plan.continuous) check(target.isolation === "hardware", "hardware_required")
  check(count(target.capacity, 128) && target.capacity > 0, "capacity")
  const slots = phases(plan.durationMs, target.capacity, plan.continuous, plan.rehearsal)
  return {
    index,
    slots,
    active: 0,
    stages: [],
    mix: 0,
    injected: 0,
    nodes: new Set(),
    last: 0,
    identityDelay: 0,
    maxGap: 0,
  }
}

function stage(slot) {
  return {
    slot,
    stats: {
      attempts: 0,
      valid: 0,
      failures: 0,
      unknown: 0,
      rejected: 0,
      expected: 0,
      injections: 0,
      unexpected: 0,
      highWater: 0,
      admitted: 0,
      confirmed: 0,
      cleaned: 0,
    },
    bins: durations.map(() => new Map()),
  }
}
function percentile(bins) {
  const sorted = [...bins].sort(([a], [b]) => a - b)
  let count = 0
  for (const [, n] of sorted) count += n
  function rank(p) {
    let left = Math.ceil((count * p) / 100)
    for (const [ms, n] of sorted) {
      left -= n
      if (left <= 0) return ms
    }
    return null
  }
  return { count, p50: rank(50), p95: rank(95), p99: rank(99) }
}
function phaseSummary({ slot, stats, bins }) {
  return {
    ...slot,
    ...stats,
    confirmedPerSecond: (stats.confirmed * 1000) / (slot.end - slot.start),
    ...Object.fromEntries(durations.map((key, i) => [key, percentile(bins[i])])),
  }
}
function projectSummary(g) {
  const summary = { index: g.index, nodeCount: g.nodes.size }
  for (const k of ["valid", "failures", "unknown", "rejected", "cleaned", "unexpected"])
    summary[k] = g.stages.reduce((total, s) => total + s.stats[k], 0)
  check(
    summary.valid > 0 && summary.failures * 1000 < summary.valid && summary.nodeCount > 0,
    "project_budget",
  )
  return summary
}
function nextKind(g) {
  if (g.injected < 2) return g.injected++ === 0 ? "timeout" : "cancel"
  const pos = (g.mix++ * 7) % 20
  return pos < 12 ? "short" : pos < 17 ? "io" : pos < 19 ? "long" : "expectedFailure"
}
function result(row, item, g) {
  const { stats, bins } = item.stage
  const regular = !Object.hasOwn(special, row.kind)
  const matched = row.outcome === "matched"
  if (!item.accepted) {
    check(
      regular &&
        row.outcome === "rejected" &&
        !item["run.submit"] &&
        row.stop === false &&
        !row.cleanup &&
        count(row.status, 499) &&
        row.status >= 400 &&
        ![401, 403, 404, 408].includes(row.status),
      "rejection",
    )
    stats.rejected++
  } else {
    check(
      row.cleanup === true &&
        row.admissionMs === item.accepted.admissionMs &&
        count(row.elapsedMs, 72000) &&
        row.elapsedMs >= row.admissionMs,
      "cleanup",
    )
    const dispatched = sha(row.nodeHash)
    if (dispatched) {
      check(count(row.queueMs, 72000) && count(row.executionMs, 72000), "timing")
      g.nodes.add(row.nodeHash)
    } else
      check(
        row.nodeHash === undefined && row.queueMs === undefined && row.executionMs === undefined,
        "dispatch",
      )
    check(
      ["succeeded", "timed_out", "failed", "canceled", "interrupted"].includes(row.state),
      "terminal",
    )
    const success =
      row.state === (special[row.kind] ?? "succeeded") && (row.kind === "cancel" || dispatched)
    check(row.outcome === (success ? "matched" : "failure"), "outcome")
    stats.cleaned++
  }
  if (regular) {
    if (matched) stats.confirmed++
    else stats.failures++
    for (const [i, key] of durations.entries()) {
      const v = row[key]
      if (v === undefined) continue
      check(item.accepted && count(v, 72000), "latency")
      bins[i].set(v, (bins[i].get(v) ?? 0) + 1)
    }
  } else {
    check(matched, "probe")
    stats.expected++
    if (row.kind !== "expectedFailure") stats.injections++
  }
}

// Limit the active map to outstanding calls. Keep one binary digest per
// admission to catch duplicate runs even after their first result and drain.
function replay({ rehearsal, hours }, observer) {
  const continuous = hours === 72
  const pending = new Map(),
    runs = new Set()
  let seq = 0,
    groups,
    plan,
    start,
    lastUtc = 0,
    offset = 0,
    verifiedHour = 1,
    drain,
    summaries,
    finished = false,
    rows = 0
  function accept(r) {
    check(!finished && r.row === ++rows, "sequence")
    const time = utc(r.utc)
    check(time >= lastUtc, "clock")
    lastUtc = time
    if (rows === 1) {
      check(
        r.event === "begin" &&
          r.type === "team" &&
          r.rehearsal === rehearsal &&
          (r.continuous === continuous || (rehearsal && r.continuous === undefined)),
        "mode",
      )
      check(
        r.drainMs === (rehearsal ? 15000 : 600000) &&
          (rehearsal
            ? count(r.durationMs, 900000) && r.durationMs >= 15000 && r.durationMs % 1000 === 0
            : r.durationMs === hours * hour),
        "duration",
      )
      plan = r
      return
    }
    if (rows === 2) {
      check(r.event === "ready" && r.projects.length === 2, "ready")
      groups = r.projects.map((target, index) => group(target, index, plan))
      for (const key of ["projectHash", "organizationHash"])
        check(r.projects[0][key] !== r.projects[1][key], "scope")
      observer?.ready(r.projects)
      return
    }
    if (rows === 3) {
      if (r.event === "started" && r.offsetMs === 0) {
        start = time
        return
      }
      check(rehearsal && r.event === "phaseStart", "origin")
      start = time - r.offsetMs
    }
    if (r.offsetMs !== undefined) {
      check(
        count(r.offsetMs) && r.offsetMs >= offset && Math.abs(time - start - r.offsetMs) <= 2000,
        "clock",
      )
      offset = r.offsetMs
    }
    if (r.event === "control") {
      check(
        !summaries &&
          !pending.size &&
          (!drain || drain.offsetMs < plan.durationMs + plan.drainMs) &&
          r.phase === "drain" &&
          r.projects.length === 2 &&
          r.offsetMs >= plan.durationMs &&
          r.offsetMs <=
            (drain ? drain.offsetMs + (rehearsal ? 1500 : 15000) + 72000 : plan.durationMs + 142000),
        "drain",
      )
      drain = r
      return
    }
    if (drain) {
      if (!summaries) {
        check(
          drain.offsetMs >= plan.durationMs + plan.drainMs &&
            drain.projects.every(
              (p) => p?.unknown === 0 && p.reservedMicros === 0 && p.blocked === false,
            ),
          "drain",
        )
        for (const g of groups) {
          check(g.stages.length === g.slots.length, "coverage")
          gap(g, plan.durationMs)
        }
        summaries = groups.flatMap((g) => g.stages.map((part) => ({ project: g.index, part })))
      }
      if (summaries.length) {
        const { project, part } = summaries.shift()
        const { stats, slot } = part
        check(
          stats.admitted === stats.cleaned &&
            stats.attempts === stats.admitted + stats.rejected &&
            (rehearsal || (stats.valid > 0 && stats.highWater === slot.slots)),
          "coverage",
        )
        match(r, { event: "phase", project, ...phaseSummary(part) }, "phase")
        return
      }
      const nodes = new Set(groups.flatMap((g) => [...g.nodes]))
      check(
        (rehearsal || nodes.size >= 3) &&
          count(r.elapsedMs) &&
          r.elapsedMs >= drain.offsetMs &&
          Math.abs(time - start - r.elapsedMs) <= 2000,
        "end",
      )
      match(
        r,
        {
          event: "end",
          complete: true,
          rehearsal,
          clean: true,
          halted: false,
          productionVerified: false,
          loadMs: plan.durationMs,
          reportedNodes: nodes.size,
          projects: groups.map(projectSummary),
        },
        "end",
      )
      finished = true
      return
    }
    if (r.event === "identity") {
      check(
        continuous &&
          r.verified === true &&
          r.hour === ++verifiedHour &&
          verifiedHour <= hours &&
          r.offsetMs >= (r.hour - 1) * hour &&
          r.offsetMs <= (r.hour - 1) * hour + 72000,
        "identity",
      )
      for (const g of groups) g.identityDelay = r.offsetMs - (r.hour - 1) * hour
      return
    }
    const g = groups[r.project]
    check(g && count(r.project, 1), "project")
    if (r.event === "phaseStart") {
      const slot = g.slots[g.stages.length]
      check(
        slot &&
          r.offsetMs >= Math.round(slot.start) &&
          r.offsetMs <= Math.round(slot.end) &&
          (!continuous || slot.hour === verifiedHour),
        "schedule",
      )
      match(r, slot, "schedule")
      if (g.stages.at(-1)?.slot.hour !== slot.hour) g.injected = 0
      g.stages.push(stage(slot))
      return
    }
    if (r.event === "submit") {
      const phase = g.stages.at(-1)
      const { stats, slot } = phase
      check(
        r.sequence === ++seq &&
          !pending.has(seq) &&
          r.kind === nextKind(g) &&
          r.hour === slot.hour &&
          r.phase === slot.phase &&
          r.offsetMs >= Math.round(slot.start) &&
          r.offsetMs <= Math.round(slot.end) &&
          (!continuous || slot.hour === verifiedHour),
        "workload",
      )
      check(
        ++g.active <= slot.slots && seq <= 2 * (128 + Math.ceil(plan.durationMs / 110)),
        "concurrency",
      )
      gap(g, r.offsetMs, g.identityDelay)
      g.identityDelay = 0
      stats.highWater = Math.max(stats.highWater, g.active)
      stats.attempts++
      if (!Object.hasOwn(special, r.kind)) stats.valid++
      pending.set(seq, { stage: phase, project: g.index, kind: r.kind, time })
      return
    }
    const item = pending.get(r.sequence)
    check(
      item &&
        time - item.time <= 72000 &&
        item.project === g.index &&
        item.kind === r.kind &&
        r.phase === item.stage.slot.phase &&
        r.hour === item.stage.slot.hour,
      "request",
    )
    if (r.event === "accepted") {
      check(!item.accepted && sha(r.runHash) && count(r.admissionMs, 72000), "admission")
      const token = Buffer.from(r.runHash, "hex").toString("latin1")
      check(!runs.has(token), "duplicate_run")
      runs.add(token)
      item.accepted = r
      item.stage.stats.admitted++
    } else if (r.event === "result") {
      result(r, item, g)
      observer?.result(r, item.accepted?.runHash)
      pending.delete(r.sequence)
      g.active--
    } else if (r.event === "uncertain") {
      check(
        r.action === (item.accepted ? "run.cancel" : "run.submit") &&
          (!item.accepted || r.kind === "cancel"),
        "uncertain",
      )
      check(!item[r.action], "replay")
      item[r.action] = true
    } else if (r.event === "conflict") {
      check(
        item.accepted && r.action === "run.cancel" && r.kind === "cancel" && !item["run.cancel"],
        "conflict",
      )
    } else
      check(
        r.event === "readRetry" &&
          ([0, 408, 429, 404].includes(r.status) || (count(r.status, 599) && r.status >= 500)),
        "event",
      )
  }
  function finish() {
    check(finished && !pending.size, "incomplete")
    const projection = Array.from({ length: hours ?? 1 }, (_, i) => {
      const entry = {
        from: new Date(start + i * hour).toISOString(),
        total: 0,
        valid: 0,
        platformFailures: 0,
        expected: 0,
        injected: 0,
        unknown: 0,
      }
      for (const g of groups) {
        let probes = 0
        for (const stage of g.stages) {
          if (stage.slot.hour !== i + 1) continue
          const s = stage.stats
          entry.total += s.attempts
          entry.valid += s.valid
          entry.platformFailures += s.failures
          entry.expected += s.expected - s.injections
          entry.injected += s.injections
          probes += s.injections
        }
        check(probes === 2, "missing_probes")
      }
      return entry
    })
    return {
      runs: runs.size,
      reportedNodes: new Set(groups.flatMap((g) => [...g.nodes])).size,
      maxSubmissionGapMs: groups.map((g) => g.maxGap),
      hours: rehearsal ? [] : projection,
    }
  }
  return { accept, finish }
}

// Optional observers collect tentative rows for offline comparisons. Only
// use their projections after the complete journal passes, including drain.
export function auditTeam(path, { hours, rehearsal = false, capacity } = {}, observer) {
  let rows = 0,
    sha256 = null
  try {
    check(rehearsal ? hours === undefined : [48, 72].includes(hours), "mode")
    check(!capacity || hours === 72, "capacity_mode")
    const trial = replay({ hours, rehearsal }, observer)
    sha256 = readJournal(path, (r) => {
      rows++
      trial.accept(r)
    })
    const observed = trial.finish()
    let capacitySha256
    if (capacity) {
      const summary = readSummary(capacity)
      const d = summary.value
      check(
        d.source === "observed" &&
          d.samplesRef === sha256 &&
          d.organizations === 2 &&
          d.hours.length === 72 &&
          d.from === observed.hours[0].from &&
          utc(d.to) === utc(d.from) + 72 * hour + 600000,
        "capacity_scope",
      )
      for (const [i, expected] of observed.hours.entries()) match(d.hours[i], expected, "capacity_hour")
      capacitySha256 = summary.hash
    }
    return { ok: true, rows, sha256, capacitySha256, ...observed, rehearsal, productionVerified: false }
  } catch (e) {
    return {
      ok: false,
      rows,
      sha256,
      reason: e instanceof Invalid ? e.message : "invalid_journal",
      productionVerified: false,
    }
  }
}

if (import.meta.main) {
  let outcome
  try {
    const { values, tokens } = parseArgs({
      tokens: true,
      options: {
        samples: { type: "string" },
        hours: { type: "string" },
        rehearsal: { type: "boolean" },
        capacity: { type: "string" },
      },
    })
    check(
      tokens.length === Object.keys(values).length &&
        values.samples &&
        values.capacity !== "" &&
        (values.hours === undefined || ["48", "72"].includes(values.hours)),
      "usage",
    )
    outcome = auditTeam(values.samples, {
      ...values,
      hours: values.hours ? Number(values.hours) : undefined,
    })
  } catch {
    outcome = { ok: false, reason: "usage", productionVerified: false }
  }
  console.log(JSON.stringify(outcome))
  if (!outcome.ok) process.exitCode = 1
}
