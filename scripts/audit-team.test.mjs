// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { auditTeam } from "./audit-team.mjs"

// Entirely synthetic calendars exercise the independent reader at every hour
// boundary. These do not execute work or establish an observation interval.
const hour = 3600000
const at = (ms) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString()
const token = (n) => n.toString(16).padStart(64, "0")
function schedule(hours) {
  const continuous = hours === 72
  const rows = []
  function emit(offset, row) {
    rows.push({ row: rows.length + 1, utc: at(offset), ...row })
  }
  emit(0, {
    event: "begin",
    run: "simulated",
    node: "test",
    type: "team",
    durationMs: hours * hour,
    drainMs: 600000,
    rehearsal: false,
    continuous,
  })
  const projects = [0, 1].map((index) => ({
    index,
    capacity: 1,
    projectHash: token(index),
    organizationHash: token(10 + index),
    image: `sha256:${token(20)}`,
    isolation: continuous ? "hardware" : "dedicated",
  }))
  emit(0, { event: "ready", projects })
  emit(0, { event: "started", offsetMs: 0 })
  const summaries = [[], []]
  let sequence = 0,
    mix = 0
  for (let h = 0; h < hours; h++) {
    const start = h * hour
    if (continuous && h > 0)
      emit(start, { event: "identity", hour: h + 1, verified: true, offsetMs: start })
    for (let n = 0; n < 60; n++) {
      const offset = start + n * 60000
      const phase = continuous || n >= 55 ? "peak" : "steady"
      const code = n < 2 ? -1 : (mix++ * 7) % 20
      const kind =
        n === 0
          ? "timeout"
          : n === 1
            ? "cancel"
            : code < 12
              ? "short"
              : code < 17
                ? "io"
                : code < 19
                  ? "long"
                  : "expectedFailure"
      const expected = { timeout: "timed_out", cancel: "canceled", expectedFailure: "failed" }[kind]
      for (const project of [0, 1]) {
        if (n === 0 || (!continuous && n === 55)) {
          const slot = {
            project,
            phase,
            hour: h + 1,
            slots: 1,
            start: offset,
            end: phase === "peak" ? start + hour : start + 55 * 60000,
          }
          emit(offset, { event: "phaseStart", ...slot, offsetMs: offset })
          summaries[project].push({
            ...slot,
            attempts: 0,
            valid: 0,
            failures: 0,
            unknown: 0,
            rejected: 0,
            expected: 0,
            injections: 0,
            unexpected: 0,
            highWater: 1,
            admitted: 0,
            confirmed: 0,
            cleaned: 0,
          })
        }
        const phaseRow = summaries[project].at(-1)
        const label = { project, hour: h + 1, phase, kind, sequence: ++sequence }
        emit(offset, { event: "submit", ...label, offsetMs: offset })
        phaseRow.attempts++
        if (h === 0 && n === 10 && project === 0) {
          phaseRow.valid++
          phaseRow.failures++
          phaseRow.rejected++
          emit(offset, { event: "result", ...label, outcome: "rejected", status: 429, stop: false })
          continue
        }
        emit(offset, { event: "accepted", ...label, runHash: token(sequence), admissionMs: 0 })
        phaseRow.admitted++
        emit(offset, {
          event: "result",
          ...label,
          state: expected ?? "succeeded",
          outcome: "matched",
          cleanup: true,
          admissionMs: 0,
          queueMs: 0,
          executionMs: 0,
          elapsedMs: 0,
          nodeHash: token(project ? 3 : (n % 2) + 1),
        })
        phaseRow.cleaned++
        if (expected) phaseRow.expected++
        else {
          phaseRow.valid++
          phaseRow.confirmed++
        }
        if (n < 2) phaseRow.injections++
      }
    }
  }
  const end = hours * hour + 600000
  for (let ms = hours * hour; ms <= end; ms += 15000)
    emit(ms, {
      event: "control",
      phase: "drain",
      offsetMs: ms,
      projects: projects.map(() => ({ unknown: 0, blocked: false, reservedMicros: 0 })),
    })
  const final = summaries.map((phases, index) => {
    const total = {
      index,
      nodeCount: index ? 1 : 2,
      valid: 0,
      failures: 0,
      unknown: 0,
      rejected: 0,
      cleaned: 0,
      unexpected: 0,
    }
    for (const s of phases) {
      for (const k of ["valid", "cleaned", "failures", "rejected"]) total[k] += s[k]
      const hist = { count: s.confirmed, p50: 0, p95: 0, p99: 0 }
      emit(end, {
        event: "phase",
        ...s,
        admissionMs: hist,
        queueMs: hist,
        executionMs: hist,
        elapsedMs: hist,
        confirmedPerSecond: (s.confirmed * 1000) / (s.end - s.start),
      })
    }
    return total
  })
  emit(end, {
    event: "end",
    projects: final,
    reportedNodes: 3,
    rehearsal: false,
    clean: true,
    productionVerified: false,
    complete: true,
    halted: false,
    elapsedMs: end,
    loadMs: hours * hour,
  })
  return rows
}
function fixture(t, hours) {
  const root = mkdtempSync(join(tmpdir(), "team-evidence-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const path = join(root, "samples.jsonl"),
    capacity = join(root, "capacity.json")
  const rows = schedule(hours)
  const write = (items = rows) =>
    writeFileSync(path, `${items.map((r) => JSON.stringify(r)).join("\n")}\n`)
  write()
  return { root, path, rows, write, capacity }
}

test("two-organization schedules replay hourly workload, probe, rejection and cleanup counts", (t) => {
  for (const hours of [48, 72]) {
    const { path, capacity } = fixture(t, hours)
    const result = auditTeam(path, { hours })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.productionVerified, false)
    assert.equal(result.hours.length, hours)
    assert.equal(result.runs, hours * 120 - 1)
    assert.equal(result.reportedNodes, 3)
    assert.equal(result.hours[0].platformFailures, 1)
    assert.deepEqual(result.maxSubmissionGapMs, [60000, 60000])
    assert.ok(
      result.hours.every(
        (h) => h.total === 120 && h.total === h.valid + h.injected + h.expected && h.injected === 4,
      ),
    )
    assert.equal(auditTeam(path, { hours: hours === 48 ? 72 : 48 }).ok, false)
    assert.equal(auditTeam(path, { rehearsal: true }).ok, false)
    if (hours !== 72) continue
    const measured = {
      source: "observed",
      samplesRef: result.sha256,
      from: at(0),
      to: at(hours * hour + 600000),
      organizations: 2,
      hours: result.hours.map((h) => ({ ...h, minSlots: 2, pendingCleanup: 0 })),
    }
    writeFileSync(capacity, JSON.stringify(measured))
    const audited = auditTeam(path, { hours, capacity })
    assert.equal(audited.ok, true)
    assert.match(audited.capacitySha256, /^[0-9a-f]{64}$/)
    measured.hours[0].platformFailures = 0
    writeFileSync(capacity, JSON.stringify(measured))
    assert.equal(auditTeam(path, { hours, capacity }).reason, "capacity_hour")
    measured.samplesRef = token(1)
    writeFileSync(capacity, JSON.stringify(measured))
    assert.equal(auditTeam(path, { hours, capacity }).reason, "capacity_scope")
  }
})

test("missing hours, duplicate work and edited summaries fail independently of the end result", (t) => {
  const { path, rows, write } = fixture(t, 72)
  for (const [which, change, why] of [
    [
      "ready",
      (r) => {
        r.projects[1].isolation = "dedicated"
      },
      "hardware_required",
    ],
    [
      "identity",
      (r) => {
        r.verified = false
      },
      "identity",
    ],
    [
      "phaseStart",
      (r) => {
        r.slots = 2
      },
      "schedule",
    ],
    [
      "submit",
      (r) => {
        r.kind = "short"
      },
      "workload",
    ],
    [
      "result",
      (r) => {
        r.cleanup = false
      },
      "cleanup",
    ],
    [
      "result",
      (r) => {
        r.outcome = "unknown"
      },
      "outcome",
    ],
    [
      "result",
      (r) => {
        r.nodeHash = undefined
        r.executionMs = undefined
        r.queueMs = undefined
      },
      "outcome",
    ],
    [
      "accepted",
      (r) => {
        r.sequence++
      },
      "request",
    ],
    [
      "accepted",
      (r) => {
        r.runHash = token(2)
      },
      "duplicate_run",
    ],
    [
      "phase",
      (r) => {
        r.queueMs.p95++
      },
      "phase",
    ],
    [
      "phase",
      (r) => {
        r.failures = 0
      },
      "phase",
    ],
    [
      "end",
      (r) => {
        r.projects[1].valid++
      },
      "end",
    ],
    [
      "end",
      (r) => {
        r.productionVerified = true
      },
      "end",
    ],
    [
      "control",
      (r) => {
        r.projects[1].unknown = 1
      },
      "drain",
    ],
  ]) {
    const i =
      which === "control"
        ? rows.findLastIndex((r) => r.event === which)
        : rows.findIndex((r) => r.event === which)
    const changed = structuredClone(rows[i])
    change(changed)
    write(rows.with(i, changed))
    assert.equal(auditTeam(path, { hours: 72 }).reason, why, which)
  }
  // Leave the workload sequence intact, but compress minute one into minute
  // zero. This creates an unobserved two-minute interval before minute two.
  write(
    rows.map((r) =>
      r.utc === at(60000) ? { ...r, utc: at(0), ...(r.offsetMs === 60000 ? { offsetMs: 0 } : {}) } : r,
    ),
  )
  assert.equal(auditTeam(path, { hours: 72 }).reason, "submission_gap")
  write(rows.slice(0, -1))
  assert.equal(auditTeam(path, { hours: 72 }).reason, "incomplete")
})

test("the offline team CLI does not print input paths, fields, parser errors or identifiers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "team-cli-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, "sensitive-name")
  writeFileSync(path, '{"private-text":0,"private-text":1}\n')
  symlinkSync(path, `${path}.link`)
  for (const input of [path, `${path}.link`]) {
    const res = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./audit-team.mjs", import.meta.url)), "--hours", "72", "--samples", input],
      { encoding: "utf8" },
    )
    assert.equal(res.status, 1)
    assert.equal(res.stderr, "")
    assert.equal(JSON.parse(res.stdout).ok, false)
    assert.doesNotMatch(res.stdout, /sensitive-name|private-text|SyntaxError/)
  }
})
