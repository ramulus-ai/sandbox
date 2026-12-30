// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { auditTeamUsage } from "./audit-team-usage.mjs"

const hash = (value) => createHash("sha256").update(value).digest("hex")
const at = (offset) => new Date(Date.UTC(2026, 0, 1) + offset).toISOString()
const image = `sha256:${hash("worker")}`
const scope = {
  deploymentId: "dedicated",
  poolId: "pool",
  organizationId: "org0",
  projectId: "project0",
}

// The first project has one timed out attempt, one cancellation before
// dispatch, and two successes. The final execution straddles the split.
function scenario() {
  const journal = [],
    entries = []
  const emit = (utc, row) => journal.push({ utc: at(utc), row: journal.length + 1, ...row })
  const target = {
    ...scope,
    image,
    capacity: 1,
    isolation: "dedicated",
    from: at(0),
    split: at(10125),
    to: at(30000),
    cpuSecondMicros: 1010,
    gibSecondMicros: 2000,
  }
  const { from, split, to } = target
  const header = {
    format: "sandbox.ledger.v2",
    ...scope,
    readAt: at(31000),
    windows: [
      { from, to: split, successes: 1 },
      { from: split, to, successes: 1 },
    ],
  }
  const projects = [0, 1].map((index) => ({
    index,
    image,
    isolation: "dedicated",
    capacity: 1,
    projectHash: hash(`project${index}`),
    organizationHash: hash(`org${index}`),
  }))
  emit(0, {
    event: "begin",
    type: "team",
    durationMs: 15000,
    drainMs: 15000,
    rehearsal: true,
    continuous: false,
  })
  emit(0, { event: "ready", projects })
  emit(0, { event: "started", offsetMs: 0 })
  const slots = [
    { phase: "steady", hour: 1, start: 0, end: 10000, slots: 1 },
    { phase: "peak", hour: 1, start: 10000, end: 15000, slots: 1 },
  ]
  let sequence = 0
  for (const [i, offset] of [0, 3000, 6000, 10000].entries()) {
    const slot = slots[Number(i === 3)]
    const kind = ["timeout", "cancel", "short", "short"][i]
    const state = ["timed_out", "canceled", "succeeded", "succeeded"][i]
    const cancel = i === 1
    const duration = i === 0 ? 2000 : 50
    const finish = cancel ? offset + 100 : offset + duration + 150
    for (const { index: project } of projects) {
      if (offset === slot.start)
        emit(offset, { event: "phaseStart", project, ...slot, offsetMs: offset })
      const label = { project, sequence: ++sequence, kind, phase: slot.phase, hour: 1 }
      const runId = `private-run-${sequence}`
      emit(offset, { event: "submit", ...label, offsetMs: offset })
      emit(offset, { event: "accepted", ...label, runHash: hash(runId), admissionMs: 0 })
      if (project) continue
      const add = (meter, start, end, units, micros = 0) =>
        entries.push({
          runId,
          resourceId: runId,
          ...(!cancel && { attemptId: `attempt-${sequence}` }),
          entryId: `${meter}-${sequence}`,
          meter,
          startAt: at(start),
          endAt: at(end),
          recordedAt: at(finish),
          rule: "allocation-v1",
          evidence: "private-proof",
          disposition: "confirmed",
          units,
          micros,
        })
      const start = offset + 100
      add("wait_ms", offset, start, 100)
      if (!cancel) {
        add("run_ms", start, start + duration, duration)
        add("vcpu_ms", start, start + duration, duration, i === 0 ? 2020 : 51)
        add("mib_ms", start, start + duration, duration * 32, i === 0 ? 125 : 4)
        add("cleanup_ms", finish - 20, finish, 20)
      }
    }
    for (const { index: project } of projects)
      emit(finish, {
        event: "result",
        project,
        sequence: sequence - 1 + project,
        kind,
        state,
        phase: slot.phase,
        hour: 1,
        createdAt: at(offset),
        finishedAt: at(finish),
        cleanup: true,
        outcome: "matched",
        admissionMs: 0,
        elapsedMs: finish - offset,
        ...(!cancel && {
          startedAt: at(offset + 100),
          nodeHash: hash(`worker${project}`),
          queueMs: 100,
          executionMs: duration + 50,
        }),
      })
  }
  for (let i = 15000; i <= 30000; i += 1500)
    emit(i, {
      event: "control",
      phase: "drain",
      offsetMs: i,
      projects: projects.map(() => ({ unknown: 0, blocked: false, reservedMicros: 0 })),
    })
  const histogram = (n) => ({ count: 1, p50: n, p95: n, p99: n })
  for (const { index: project } of projects)
    for (const slot of slots) {
      const probes = slot.start === 0 ? 2 : 0
      emit(30000, {
        ...slot,
        event: "phase",
        project,
        attempts: 1 + probes,
        valid: 1,
        failures: 0,
        unknown: 0,
        rejected: 0,
        expected: probes,
        injections: probes,
        unexpected: 0,
        highWater: 1,
        admitted: 1 + probes,
        confirmed: 1,
        cleaned: 1 + probes,
        confirmedPerSecond: 1000 / (slot.end - slot.start),
        admissionMs: histogram(0),
        queueMs: histogram(100),
        executionMs: histogram(100),
        elapsedMs: histogram(200),
      })
    }
  emit(30000, {
    event: "end",
    clean: true,
    complete: true,
    rehearsal: true,
    halted: false,
    reportedNodes: 2,
    elapsedMs: 30000,
    loadMs: 15000,
    productionVerified: false,
    projects: projects.map(({ index }) => ({
      index,
      valid: 2,
      nodeCount: 1,
      failures: 0,
      unknown: 0,
      rejected: 0,
      cleaned: 4,
      unexpected: 0,
    })),
  })
  return { journal, header, entries, target, aliases: [] }
}

function save(t, edit) {
  const root = mkdtempSync(join(tmpdir(), "team-usage-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = scenario()
  edit?.(data)
  const { entries, aliases, header, journal } = data
  function stream(filename, rows) {
    const file = join(root, filename)
    writeFileSync(file, rows.map((x) => `${JSON.stringify(x)}\n`).join(""))
    return file
  }
  return {
    samples: stream("samples", journal),
    target: stream("target", [data.target]),
    ledger: stream("ledger", [
      header,
      ...entries,
      ...aliases,
      { sources: entries.length, duplicates: aliases.length },
    ]),
    rehearsal: true,
  }
}

test("match actual worker time, per-run prices and fractions across the split", (t) => {
  const r = auditTeamUsage(save(t))
  assert.ok(r.ok, JSON.stringify(r))
  assert.equal(r.dispatched, 3)
  assert.equal(r.observedStarts, 0)
  assert.equal(r.admitted, 4)
  assert.equal(r.cleanSuccesses, 2)
  assert.equal(r.computeMicros, 2255)
  assert.deepEqual(
    r.windows.map((w) => w.computeMicros),
    [2227, 28],
  )
  assert.deepEqual(
    r.windows.map((w) => w.unsuccessfulComputeMicros),
    [2145, 0],
  )
  assert.deepEqual(
    r.windows.map((w) => w.units.run_ms),
    [2075, 25],
  )
  assert.deepEqual(
    r.windows.map((w) => w.units.wait_ms),
    [400, 0],
  )
  assert.deepEqual(
    r.windows.map((w) => w.units.cleanup_ms),
    [40, 20],
  )
  assert.equal(r.productionVerified || r.billingAuthorized || r.hostingEnabled, false)
  assert.doesNotMatch(JSON.stringify(r), /private-|attempt-|project0|org0/)
})

test("the observed clock moves only the covered part of a run across a billing boundary", (t) => {
  const r = auditTeamUsage(
    save(t, ({ entries }) => {
      for (const e of entries) {
        if (!["run_ms", "vcpu_ms", "mib_ms"].includes(e.meter)) continue
        e.rule = "execution-v2"
        if (e.runId === "private-run-7") {
          e.startAt = at(10075)
          e.endAt = at(10125)
        }
      }
    }),
  )
  assert.ok(r.ok, JSON.stringify(r))
  assert.equal(r.observedStarts, 3)
  assert.equal(r.computeMicros, 2255)
  assert.deepEqual(
    r.windows.map((w) => w.computeMicros),
    [2255, 0],
  )
  assert.deepEqual(
    r.windows.map((w) => w.units.run_ms),
    [2100, 0],
  )
  assert.deepEqual(
    r.windows.map((w) => w.cleanSuccesses),
    [1, 1],
  )
  assert.equal(r.windows[0].cpuMicros, 2122)
  assert.equal(r.windows[0].memoryMicros, 133)
})

test("reject equal totals with swapped run charges, missing coverage and wrong scope", (t) => {
  const cases = [
    ["missing_meter", ({ entries }) => entries.splice(4, 1)],
    [
      "allocation_scope",
      ({ entries }) => {
        entries[0].rule = "execution-v2"
      },
    ],
    [
      "allocation",
      ({ entries }) => {
        entries[2].rule = "execution-v2"
      },
    ],
    [
      "runtime",
      ({ entries }) => {
        Object.assign(entries[1], { rule: "execution-v2", startAt: at(101), endAt: at(2101) })
      },
    ],
    [
      "runtime",
      ({ entries }) => {
        const wall = entries.findLast((e) => e.meter === "run_ms")
        Object.assign(wall, { rule: "execution-v2", startAt: at(9999), endAt: at(10049) })
      },
    ],
    [
      "allocation",
      ({ entries }) => {
        const rows = entries.filter((e) => e.meter === "vcpu_ms")
        rows[0].micros--
        rows[1].micros++
      },
    ],
    [
      "allocation",
      ({ entries }) => {
        entries.find((e) => e.meter === "mib_ms").units++
      },
    ],
    [
      "wait",
      ({ entries }) => {
        entries[0].startAt = at(1)
      },
    ],
    [
      "cleanup",
      ({ entries }) => {
        entries.find((e) => e.meter === "cleanup_ms").units++
      },
    ],
    [
      "missing_meter",
      ({ entries }) => {
        entries.splice(2, 1)
      },
    ],
    [
      "attempt",
      ({ entries }) => {
        entries[1].attemptId = "another-attempt"
      },
    ],
    [
      "runtime",
      ({ entries }) => {
        entries[1].endAt = at(2500)
      },
    ],
    [
      "extra_run",
      ({ entries }) => {
        entries[1].runId = "private-run-2"
      },
    ],
    [
      "allocation_scope",
      ({ entries }) => {
        entries[1].resourceId = "other"
      },
    ],
    [
      "successes",
      ({ header }) => {
        header.windows[0].successes++
        header.windows[1].successes--
      },
    ],
    [
      "incomplete_period",
      ({ header }) => {
        header.readAt = at(29000)
      },
    ],
    [
      "unknown_duration",
      ({ entries }) => {
        Object.assign(entries[1], { units: null, micros: null, disposition: "unknown" })
      },
    ],
    [
      "sample_time",
      ({ journal }) => {
        delete journal.find((r) => r.event === "result").finishedAt
      },
    ],
    [
      "sample_time",
      ({ journal }) => {
        journal.find((r) => r.event === "result").startedAt = at(99)
      },
    ],
    [
      "project",
      ({ target }) => {
        target.organizationId = "org1"
      },
    ],
    [
      "project",
      ({ target }) => {
        target.image = `sha256:${hash("another")}`
      },
    ],
    [
      "ledger",
      ({ target }) => {
        target.deploymentId = "another"
      },
    ],
    [
      "journal",
      ({ journal }) => {
        journal.pop()
      },
    ],
    [
      "allocation",
      ({ target }) => {
        target.cpuSecondMicros++
      },
    ],
    [
      "unstarted_compute",
      ({ entries }) => {
        const original = entries[1]
        const cancel = entries.find((e) => e.runId === "private-run-3")
        entries.push({ ...cancel, entryId: "fabricated", meter: original.meter, recordedAt: at(15000) })
      },
    ],
    [
      "duplicate_meter",
      ({ entries }) => {
        entries.push({
          ...entries[1],
          entryId: "duplicate-wall",
          startAt: at(110),
          recordedAt: at(15000),
        })
      },
    ],
  ]
  for (const [why, edit] of cases) {
    const r = auditTeamUsage(save(t, edit))
    assert.deepEqual(
      r,
      {
        ok: false,
        blockedAt: why,
        productionVerified: false,
        billingAuthorized: false,
        hostingEnabled: false,
      },
      why,
    )
  }
})

test("resolve a reversed allocation once across both windows and exclude supplier overhead", (t) => {
  const result = auditTeamUsage(
    save(t, ({ entries, aliases }) => {
      const cpu = entries.findLast((e) => e.meter === "vcpu_ms")
      const original = { ...cpu }
      cpu.micros++
      entries.push({
        ...cpu,
        recordedAt: at(18000),
        entryId: "undo",
        reverses: cpu.entryId,
        disposition: "reversal",
      })
      entries.push({ ...original, recordedAt: at(19000), entryId: "replace", corrects: cpu.entryId })
      aliases.push({ entryId: "repeat", canonicalId: "replace", recordedAt: at(21000) })
      entries.push({
        ...original,
        meter: "allocated_slot_ms",
        entryId: "supplier",
        micros: 9999,
        recordedAt: at(20000),
      })
    }),
  )
  assert.ok(result.ok, JSON.stringify(result))
  assert.equal(result.reversals, 1)
  assert.equal(result.duplicates, 1)
  assert.equal(result.excluded, 1)
  assert.equal(result.computeMicros, 2255)
})

function workerEvidence(t, change = () => {}) {
  const jobs = []
  const files = save(t, ({ entries }) => {
    for (const e of entries) {
      if (!e.attemptId) continue
      if (!["wait_ms", "cleanup_ms"].includes(e.meter)) e.rule = "execution-v2"
      if (e.meter !== "run_ms") continue
      const data = {
        runtime: "dedicated",
        phase: "settled",
        nodeId: "worker0",
        runId: e.runId,
        attemptId: e.attemptId,
        projectId: scope.projectId,
        completion: {
          outcome: e.runId === "private-run-1" ? "timed_out" : "succeeded",
          durationMs: e.units,
          executionStartedAt: e.startAt,
          cleanupReceipt: e.evidence,
          cleanupMs: 20,
        },
      }
      jobs.push(data)
    }
    change(jobs[0], entries)
  })
  const dir = realpathSync(dirname(files.samples))
  const receipts = ["a", "b"].map((n) => join(dir, n))
  for (const path of receipts) mkdirSync(path, { mode: 0o700 })
  const digests = []
  for (const data of jobs) {
    const bytes = JSON.stringify({ version: 1, data, checksum: hash(JSON.stringify(data)) })
    writeFileSync(join(receipts[0], `${hash(data.attemptId)}.json`), bytes, { mode: 0o600 })
    digests.push([hash(data.runId), hash(bytes)])
  }
  const expected = hash(
    digests
      .sort()
      .map(([, sha]) => sha)
      .join(""),
  )
  return {
    input: { ...files, receipts },
    expected,
    file: join(receipts[0], `${hash(jobs[0].attemptId)}.json`),
  }
}

test("join by exact attempt without scanning unrelated worker records", (t) => {
  const { input, expected } = workerEvidence(t)
  writeFileSync(join(input.receipts[0], "unrelated.json"), "irrelevant")
  const report = auditTeamUsage(input)
  assert.ok(report.ok, JSON.stringify(report))
  assert.equal(report.verifiedReceipts, 3)
  assert.equal(report.receiptsSha256, expected)
  assert.equal(report.observedStarts, 3)
  assert.equal(
    auditTeamUsage({ ...input, receipts: input.receipts.toReversed() }).receiptsSha256,
    expected,
  )
  assert.doesNotMatch(JSON.stringify(report), /private-|worker0|attempt-|project0|team-usage-/)
  assert.equal(
    auditTeamUsage({ ...input, receipts: [], hours: 72, rehearsal: false }).blockedAt,
    "receipts",
  )
})

test("catch a consistent ledger rewrite and a receipt from the wrong execution", (t) => {
  const { input } = workerEvidence(t, (_job, entries) => {
    // The three recomputed charges agree with one another but not the local receipt.
    for (const e of entries.slice(1, 4)) {
      e.endAt = at(1100)
      e.units = e.meter === "mib_ms" ? 32000 : 1000
      e.micros = e.meter === "run_ms" ? 0 : e.meter === "mib_ms" ? 63 : 1010
    }
  })
  assert.equal(auditTeamUsage({ ...input, receipts: [] }).ok, true)
  assert.equal(auditTeamUsage(input).blockedAt, "receipt_clock")
  for (const edit of [
    (d) => {
      d.nodeId = "wrong"
    },
    (d) => {
      d.runId = "wrong"
    },
    (d) => {
      d.projectId = "wrong"
    },
    (d) => {
      d.runtime = "hardware"
    },
    (d) => {
      d.phase = "cleaned"
    },
    (d) => {
      d.completion.cleanupMs++
    },
    (d) => {
      d.completion.cleanupReceipt = "other"
    },
    (d) => {
      d.completion.outcome = "failed"
    },
  ])
    assert.equal(auditTeamUsage(workerEvidence(t, edit).input).blockedAt, "receipt")
})

test("never follow unsafe files or accept two copies of a worker receipt", (t) => {
  for (const mutate of [
    (file) => rmSync(file),
    (file) => writeFileSync(file, "{}"),
    (file) => chmodSync(file, 0o644),
    (file, copy) => copyFileSync(file, copy),
    (file, copy) => {
      copyFileSync(file, copy)
      rmSync(file)
      symlinkSync(copy, file)
    },
  ]) {
    const { input, file } = workerEvidence(t)
    mutate(file, join(input.receipts[1], basename(file)))
    assert.equal(auditTeamUsage(input).blockedAt, "receipt")
  }
})

test("CLI reports only the blocked step, never inputs, paths, failed rows or command contents", (t) => {
  const files = save(t, ({ entries }) => {
    entries[0].runId = "private-secret"
  })
  const cli = fileURLToPath(new URL("./audit-team-usage.mjs", import.meta.url))
  const args = ["--samples", files.samples, "--target", files.target, "--ledger", files.ledger]
  for (const mode of [["--rehearsal"], ["--hours", "72", "--rehearsal"], [], ["--hours", "1"]]) {
    const p = spawnSync(process.execPath, [cli, ...args, ...mode], { encoding: "utf8" })
    assert.equal(p.status, 1)
    assert.equal(JSON.parse(p.stdout).blockedAt, mode.length === 1 ? "extra_run" : "usage")
    assert.doesNotMatch(p.stdout + p.stderr, /private-|team-usage-|org0|project0/)
  }
})
