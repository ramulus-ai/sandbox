// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { audit, compare, replay } from "./audit-soak.mjs"
import { checkpointSamples, schedule, workload } from "./soak.mjs"

const start = Date.parse("2025-01-01T00:00:00.123Z")
const hour = 3600000
const sha = (text) => createHash("sha256").update(text).digest("hex")
const iso = (ms) => new Date(start + ms).toISOString()
const quantiles = (count, ms) => ({ count, p50: ms, p95: ms, p99: ms })

// Drive a virtual clock. Send full schedules directly to the streaming state
// machine so even the 48-hour case needs no large fixture or temporary file.
function generate(send, { hours = 0, legacy = false, refused = 0, seconds = 15 } = {}) {
  const rehearsal = !hours
  const duration = rehearsal ? seconds * 1000 : hours * hour
  const drain = rehearsal ? 15000 : 600000
  const step = rehearsal ? 1000 : 15000
  const plan = { duration, peak: rehearsal ? 5000 : 300000, continuous: false }
  const capacity = 4
  const summaries = []
  const checkpoint = checkpointSamples()
  let row = 0,
    seq = 0,
    mix = 0,
    valid = 0,
    expected = 0,
    errors = 0,
    late
  const emit = (at, data) => send({ row: ++row, utc: iso(at), ...data })
  const usage = (running) => ({
    running,
    cleanupPending: 0,
    admissionPaused: false,
    backupConfigured: false,
    backupOnline: false,
    backupErrors: 0,
    oldestChangeSeconds: null,
    snapshotMaxUs: null,
    snapshotCount: null,
    ...checkpoint.observe({ checkpoint: { count: 2, errors: 1, totalUs: 50, maxUs: 30 } }),
  })
  emit(-50, {
    event: "begin",
    run: "00000000-0000-4000-8000-000000000000",
    node: "v24.0.0",
    capacity,
    imageHash: sha("image"),
    rehearsal,
    durationMs: duration,
    drainMs: drain,
    continuous: false,
  })
  emit(-10, { event: "ready", ...usage(0) })
  if (!legacy) emit(0, { event: "started" })
  for (let at = 0; at < duration; ) {
    const slot = schedule(plan, capacity, at)
    const { phase, slots, end } = slot
    const peak = phase === "peak"
    const label = { phase, hour: slot.hour }
    const c = {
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
      peakObserved: slots,
      excessRejected: 0,
      excessAccepted: 0,
      holdAttempts: 0,
      cleanupPeak: 0,
      probeRefreshes: 0,
      probeExpirations: 0,
      probeSample: null,
    }
    function control(t, running) {
      emit(t, { event: "control", ...label, offsetMs: t, readMs: 0, ...usage(running) })
    }
    function submit(t, kind) {
      const key = { ...label, kind, sequence: ++seq }
      emit(t, { event: "submit", ...key, offsetMs: t })
      c.attempts++
      return key
    }
    function accept(t, key) {
      const recovered = key.sequence === 1
      if (recovered) emit(t, { event: "uncertain", ...key, operation: "start" })
      emit(t, {
        event: "accepted",
        ...key,
        admissionMs: 0,
        recovered,
        jobHash: key.sequence.toString(16).padStart(64, "0"),
      })
      c.admitted++
      return (ms) =>
        emit(t + ms, {
          event: "result",
          ...key,
          admissionMs: 0,
          recovered,
          cleanup: true,
          serviceMs: ms,
          elapsedMs: ms,
          outcome: "matched",
        })
    }
    emit(at, { event: "phaseStart", ...slot, offsetMs: at })
    late?.()
    late = undefined
    if (peak) {
      const holds = Array.from({ length: slots }, () => accept(at, submit(at, "hold")))
      c.holdAttempts = slots
      c.controls = slots + 1
      control(at + 250, slots)
      const extra = submit(at + 250, "excess")
      emit(at + 251, {
        event: "result",
        ...extra,
        outcome: "excessRejected",
        elapsedMs: 1,
        status: 429,
        code: "concurrency_limit",
      })
      c.excessRejected = 1
      c.probeSample = { oldestHoldMs: 250, sampleAgeMs: 0, confirmed: false }
      for (const finish of holds.reverse()) finish(750)
      at += step
    } else {
      const finish = ["timeout", "cancel"].map((kind) => accept(at, submit(at, kind)))
      const regular = workload(mix++)
      finish.push(accept(at, submit(at, regular)))
      control(at, slots)
      for (const done of finish.reverse()) done(100)
      if (regular === "expectedFailure") c.expected++
      else {
        c.valid++
        c.confirmed++
      }
      c.expected += 2
      at += step
    }
    for (; at < end; at += step) {
      const job = submit(at, workload(mix++))
      const failure = errors < refused && job.kind !== "expectedFailure"
      if (failure) {
        emit(at + 100, {
          event: "result",
          ...job,
          elapsedMs: 100,
          outcome: "rejected",
          status: 429,
          code: "checkpoint_busy",
        })
        c.rejected++
        c.checkpointBusy++
        c.failures++
        errors++
      } else {
        const done = accept(at, job)
        if (!peak && at + step === end && job.kind !== "expectedFailure") late = () => done(step)
        else done(100)
      }
      if (job.kind === "expectedFailure") c.expected++
      else {
        c.valid++
        if (!failure) c.confirmed++
      }
      control(at + 110, 0)
    }
    const spanMs = end - slot.start
    valid += c.valid
    expected += c.expected
    summaries.push({
      event: "phase",
      ...slot,
      ...c,
      spanMs,
      confirmedPerSecond: (c.confirmed * 1000) / spanMs,
      admissionMs: quantiles(c.confirmed, 0),
      elapsedMs: quantiles(c.valid, 100),
    })
    if (late) {
      for (const p of [50, 95, 99]) {
        if (Math.ceil((c.valid * p) / 100) === c.valid) summaries.at(-1).elapsedMs[`p${p}`] = step
      }
    }
  }
  for (const s of summaries) emit(duration, s)
  for (let t = duration; t <= duration + drain; t += step) {
    emit(t, { event: "control", phase: "drain", offsetMs: t, readMs: 0, ...usage(0) })
  }
  emit(duration + drain, {
    event: "end",
    complete: true,
    clean: true,
    valid,
    errors,
    expected,
    unknown: 0,
    rejected: errors,
    checkpointBusy: errors,
    excessAccepted: 0,
    excessRejected: summaries.length / 2,
    observedHours: summaries.length / 2,
    ...checkpoint.summary(),
    elapsedMs: duration + drain,
  })
}

function simulate(options, change = () => {}) {
  const run = replay(!options.hours)
  generate((r) => {
    change(r)
    run.accept(r)
  }, options)
  return run.result()
}

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "audit-soak-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, "private-marker")
}
function short(options) {
  const rows = []
  generate((r) => rows.push(r), options)
  return rows
}
const encode = (rows) => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`
function cli(...args) {
  const script = fileURLToPath(new URL("./audit-soak.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 5000 })
  assert.equal(result.stderr, "")
  assert.doesNotMatch(result.stdout, /private-marker/)
  const report = JSON.parse(result.stdout)
  assert.equal(result.status, report.ok ? 0 : 1)
  return report
}

test("24 hours, overlapping sequences, one refused valid request, and Operations reconciliation", (t) => {
  const result = simulate({ hours: 24, refused: 1 })
  assert.equal(result.hours.length, 24)
  assert.deepEqual(result.hours[0], {
    start: iso(0),
    steady: 3,
    peak: 4,
    peakSeconds: 300,
    excessRejected: 1,
    valid: 227,
    platformErrors: 1,
    unknown: 0,
    cleanupPending: 0,
  })
  assert.equal(result.totals.checkpointBusy, 1)
  assert.equal(result.totals.errors, 1)
  assert.equal(result.drainSeconds, 600)
  const path = temp(t)
  const { hours, capacity, drainSeconds, unexplained } = result
  const base = { hours, capacity, drainSeconds, unexplained, checks: { linuxDocker: true }, hotUs: [2] }
  const bytes = `${JSON.stringify(base, null, 2)}\n`
  writeFileSync(path, bytes)
  assert.equal(compare(path, result), sha(bytes))
  for (const change of [
    (o) => o.hours.pop(),
    (o) => o.capacity++,
    (o) => o.unexplained++,
    (o) => o.drainSeconds--,
    (o) => {
      o.Capacity = 10
    },
    (o) => {
      o.hours[2].start = iso(1)
    },
    ...Object.keys(hours[0]).map((key) => (o) => delete o.hours[0][key]),
  ]) {
    const changed = structuredClone(base)
    change(changed)
    writeFileSync(path, JSON.stringify(changed))
    assert.throws(() => compare(path, result), /operations_/)
  }
})

test("48 consecutive hours, no phase resets of the mix or origin", () => {
  const r = simulate({ hours: 48 })
  assert.equal(r.hours.length, 48)
  assert.equal(r.hours[47].start, iso(47 * hour))
  assert.equal(r.totals.excessRejected, 48)
  assert.equal(
    r.totals.valid,
    r.hours.reduce((sum, h) => sum + h.valid, 0),
  )
})

test("strict profiles, full mix, clock, and aggregate error budget", () => {
  assert.throws(() => simulate({ hours: 24, legacy: true }), /missing_started/)
  assert.throws(() => simulate({ hours: 72 }), /wrong_profile/)
  assert.throws(() => simulate({ hours: 24, refused: 6 }), /error_budget/)
  assert.throws(
    () =>
      simulate({ hours: 24 }, (r) => {
        if (r.event === "begin") r.continuous = true
      }),
    /wrong_profile/,
  )
  assert.throws(
    () =>
      simulate({ hours: 24 }, (r) => {
        if (r.event === "started") r.utc = iso(-1000)
      }),
    /clock_order/,
  )
})

test("CLI hashes exact bytes across chunks and gates both rehearsal formats", (t) => {
  const path = temp(t)
  for (const legacy of [false, true]) {
    const rows = short({ legacy, seconds: 60 })
    const text = encode(rows)
    assert.ok(text.length > 65536)
    writeFileSync(path, text)
    assert.equal(cli(path).ok, false)
    const result = cli("--samples", path, "--rehearsal")
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.qualifying, false)
    assert.equal(result.sha256, sha(text))
    assert.equal(result.rows, rows.length)
    assert.deepEqual(result.hours, [])
    assert.equal(result.drainSeconds, 15)
    assert.equal(cli(path, "--operations", path, "--rehearsal").ok, false)
  }
})

test("reject contradictions even when the end row still claims success", () => {
  const cases = [
    ["begin", { capacity: 129 }],
    ["ready", { running: 1 }],
    ["started", { event: "ready" }],
    ["phaseStart", { slots: 4 }],
    ["phaseStart", { end: 999 }],
    ["phaseStart", { row: 2 }],
    ["submit", { sequence: 2 }],
    ["submit", { kind: "long" }],
    ["submit", { utc: iso(-1) }],
    ["submit", { offsetMs: 9999 }],
    ["uncertain", { operation: "cancel" }],
    ["accepted", { recovered: false }],
    ["accepted", { sequence: 10 }],
    ["accepted", { admissionMs: -1 }],
    ["result", { kind: "io" }],
    ["result", { outcome: "unknown" }],
    ["result", { cleanup: false }],
    ["result", { recovered: true }],
    ["result", { phase: "peak" }],
    ["result", { elapsedMs: 60001 }],
    ["control", { admissionPaused: true }],
    ["control", { cleanupPending: 1 }],
    ["control", { running: 2 }],
    ["control", { checkpointErrors: 2 }],
    ["control", { checkpointDelta: null }],
    ["control", { backupErrors: 1 }],
    ["control", { lastCheckpointFailed: true }],
    ["control", { checkpointReset: true }],
    ["phase", { valid: 999 }],
    ["phase", { attempts: 99 }],
    ["phase", { peakObserved: 0 }],
    ["phase", { elapsedMs: null }],
    ["phase", { excessAccepted: 1 }],
    ["phase", { expected: 0 }],
    ["end", { unknown: 1 }],
    ["end", { clean: false }],
    ["end", { complete: false }],
    ["end", { excessRejected: 2 }],
    ["end", { elapsedMs: 29000 }],
    ["end", { checkpointFailureObserved: true }],
    ["end", { valid: 1 }],
  ]
  for (const [event, change] of cases) {
    let used = false
    assert.throws(
      () =>
        simulate({}, (r) => {
          if (!used && r.event === event) {
            Object.assign(r, change)
            used = true
          }
        }),
      undefined,
      JSON.stringify({ event, change }),
    )
    assert.ok(used)
  }
})

test("probe needs live holds, full sample and the specific excess rejection", () => {
  for (const [event, change] of [
    ["control", { running: 3 }],
    ["control", { offsetMs: 9900 }],
    ["phase", { probeSample: null }],
    ["phase", { holdAttempts: 2 }],
    ["phase", { probeRefreshes: 2 }],
    ["phase", { excessRejected: 0 }],
    ["submit", { kind: "short" }],
  ]) {
    assert.throws(() =>
      simulate({}, (r) => {
        if (r.phase === "peak" && r.event === event) Object.assign(r, change)
      }),
    )
  }
  for (const change of [
    { status: 503 },
    { code: "checkpoint_busy" },
    { outcome: "excessAccepted" },
    { outcome: "rejected" },
  ]) {
    assert.throws(() =>
      simulate({}, (r) => {
        if (r.outcome === "excessRejected") Object.assign(r, change)
      }),
    )
  }
})

test("reject incomplete streams, switched labels, late controls and unclean drain", (t) => {
  const path = temp(t)
  for (const change of [
    (rows) => rows.pop(),
    (rows) => rows.push({ ...rows.at(-1), row: rows.length + 1 }),
    (rows) => rows.splice(-2, 1),
    (rows) => {
      rows.at(-2).running = 1
    },
    (rows) => {
      rows.at(-2).offsetMs--
    },
    (rows) => {
      rows.at(-3).offsetMs -= 5000
    },
    (rows) => {
      rows.find((r) => r.event === "phase").event = "controlFailure"
    },
    (rows) => {
      rows.find((r) => r.kind === "excess" && r.event === "result").sequence--
    },
    (rows) => {
      rows.find((r) => r.event === "accepted").event = "aborted"
    },
  ]) {
    const rows = short()
    change(rows)
    writeFileSync(path, encode(rows))
    assert.equal(audit(path, { rehearsal: true }).ok, false)
  }
})

test("safe failures for malformed input, giant lines, links and arguments", (t) => {
  const path = temp(t)
  for (const data of [
    "",
    "\n",
    "private-marker\n",
    "x".repeat(16385),
    Buffer.from([255, 10]),
    '{"row":1,"row":1}\n',
    encode(short()).trimEnd(),
  ]) {
    writeFileSync(path, data)
    const r = audit(path, { rehearsal: true })
    assert.equal(r.ok, false)
    assert.doesNotMatch(JSON.stringify(r), /private-marker/)
  }
  symlinkSync(path, `${path}.link`)
  assert.equal(cli(`${path}.link`).ok, false)
  assert.equal(cli("--private-marker").ok, false)
  assert.equal(cli("--samples", path, "--samples", path).ok, false)
  assert.equal(cli(`${path}.missing`).ok, false)
})

test("control reads can straddle results but the next submission cannot predate read completion", () => {
  const rows = short()
  const i = rows.findIndex((r) => r.event === "control")
  const [read] = rows.splice(i, 1)
  // All three jobs settle while the usage request is outstanding.
  rows.splice(i + 3, 0, { ...read, utc: iso(150), readMs: 150 })
  function checkRows() {
    const run = replay(true)
    for (const [index, r] of rows.entries()) run.accept({ ...r, row: index + 1 })
    return run.result()
  }
  assert.equal(checkRows().totals.excessRejected, 1)
  rows[i + 4].offsetMs = 120
  assert.throws(checkRows, /offset_order/)
})

test("a slow peak read needs confirmation with unchanged holds", () => {
  const rows = short()
  const i = rows.findIndex((r) => r.event === "control" && r.phase === "peak")
  const read = rows[i]
  rows[i] = { ...read, offsetMs: 10000, utc: iso(10260), readMs: 260 }
  rows.splice(i + 1, 0, { ...read, offsetMs: 10510, utc: iso(10770), readMs: 260 })
  for (const r of rows) {
    if (r.kind === "excess") {
      if (r.event === "submit") r.offsetMs = 10770
      r.utc = iso(r.event === "submit" ? 10770 : 10771)
    }
    if (r.kind === "hold" && r.event === "result") {
      r.utc = iso(10800)
      r.elapsedMs = r.serviceMs = 800
    }
  }
  const phase = rows.find((r) => r.event === "phase" && r.phase === "peak")
  phase.probeRefreshes = 1
  phase.probeSample = { sampleAgeMs: 260, oldestHoldMs: 770, confirmed: true }
  const checkRows = () => {
    const run = replay(true)
    for (const [index, r] of rows.entries()) run.accept({ ...r, row: index + 1 })
    return run.result()
  }
  assert.equal(checkRows().totals.excessRejected, 1)
  phase.probeSample.confirmed = false
  assert.throws(checkRows, /probe_sample/)
})
