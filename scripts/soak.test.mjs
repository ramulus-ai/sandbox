// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { readOnlyFetch, recoverSoak } from "./recover-soak.mjs"
import {
  checkpointSamples,
  exercise,
  journal,
  options,
  peakWindow,
  sample,
  schedule,
  targetFile,
  workload,
} from "./soak.mjs"
import { createCheckpoint, readCheckpoint } from "./soak-checkpoint.mjs"

const args = ["--allow-synthetic", "--target", "target", "--out", "new"]
const info = {
  version: "v1",
  features: [],
  image: "synthetic",
  runnerReady: true,
  admin: true,
  credentialId: "admin",
  isolation: "docker",
  network: "none",
  sourceUrl: "/source.tar.gz",
  backupOnline: false,
  backupConfigured: false,
  limits: {
    memoryMB: 64,
    cpus: 1,
    concurrent: 1,
    timeoutSeconds: 20,
    outputBytes: 65536,
    volumes: 2,
    volumeBytes: 1024,
  },
}
const usage = {
  running: 0,
  cleanupPending: 0,
  jobs: { completed: 0, succeeded: 0, interrupted: 0, wallMs: 0, allocatedCpuMs: 0 },
  volumes: 0,
  snapshots: 0,
  changedVolumes: 0,
  backupWarnings: 0,
  backupErrors: 0,
  backupConfigured: false,
  backupOnline: false,
  admissionPaused: false,
}
const canary = "PRIVATE-TEST-MARKER"
const fixture = (t, baseUrl = "http://127.0.0.1:7460") => {
  const dir = mkdtempSync(join(tmpdir(), "soak-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "target.json")
  const token = join(dir, "key")
  const out = join(dir, "result.jsonl")
  const write = (extra = {}) =>
    writeFileSync(
      path,
      JSON.stringify({
        synthetic: true,
        baseUrl,
        tokenFile: "key",
        image: "synthetic",
        capacity: 1,
        ...extra,
      }),
      { mode: 0o600 },
    )
  write()
  writeFileSync(token, canary, { mode: 0o600 })
  return { path, token, out, write }
}

test("duration, opt-in, steps and deterministic mix", () => {
  for (const n of [24, 48, 72]) {
    const p = options([...args, "--hours", String(n)])
    assert.equal(p.duration, n * 3600000)
    assert.equal(p.drain, 600000)
    for (let h = 0; h < n; h++) {
      assert.equal(schedule(p, 11, h * 3600000 + 3299999).slots, n === 72 ? 11 : 8)
      assert.equal(schedule(p, 11, h * 3600000 + 3300000).slots, 11)
      assert.equal(schedule(p, 11, h * 3600000).hour, h + 1)
    }
    assert.equal(schedule(p, 11, p.duration), undefined)
  }
  const mix = Array.from({ length: 20 }, (_, i) => workload(i))
  assert.deepEqual(
    ["short", "io", "long", "expectedFailure"].map((k) => mix.filter((v) => v === k).length),
    [12, 5, 2, 1],
  )
  for (const bad of [
    [],
    ["--hours", "1"],
    ["--seconds", "901"],
    ["--seconds", "0"],
    ["--hours", "24", "--seconds", "15"],
    ["--token", canary],
  ])
    assert.throws(() => options([...args, ...bad]))
  assert.throws(() => options([...args.slice(1), "--hours", "24"]))
})

test("peak observations need the same confirmed holds before and after sampling", () => {
  const peak = peakWindow(2)
  peak.admit(1, 10)
  const partial = peak.begin()
  peak.admit(2, 30)
  assert.equal(peak.observe(partial, 2, 40, 55), undefined)
  const full = peak.begin()
  assert.equal(peak.observe(full, 1, 50, 60), undefined)
  peak.release(1)
  peak.admit(3, 200)
  assert.equal(peak.observe(full, 2, 250, 260), undefined)
  assert.deepEqual(peak.observe(peak.begin(), 2, 260, 262), {
    oldestHoldMs: 232,
    sampleAgeMs: 2,
    confirmed: false,
  })
  peak.release(2)
  assert.equal(peak.observe(peak.begin(), 2, 271, 281), undefined)
})

test("stale occupancy requires confirmation and expiring holds cannot justify a probe", () => {
  const peak = peakWindow(1)
  peak.admit(1, 0)
  assert.deepEqual(peak.observe(peak.begin(), 1, 10, 840), { defer: "refresh" })
  assert.equal(peak.observe(peak.begin(), 0, 852, 860), undefined)
  assert.deepEqual(peak.observe(peak.begin(), 1, 880, 1250), { defer: "refresh" })
  peak.release(1)
  peak.admit(2, 1280)
  assert.deepEqual(peak.observe(peak.begin(), 1, 1300, 1600), { defer: "refresh" })
  assert.deepEqual(peak.observe(peak.begin(), 1, 1620, 2010), {
    oldestHoldMs: 730,
    sampleAgeMs: 390,
    confirmed: true,
  })
  assert.deepEqual(peak.observe(peak.begin(), 1, 6700, 7020), { defer: "hold_expiring" })
  assert.deepEqual(peak.observe(peak.begin(), 1, 7021, 7030), { defer: "hold_expiring" })
})

test("private input and exclusive append-only output", (t) => {
  const f = fixture(t)
  assert.equal(targetFile(f.path).capacity, 1)
  for (const bad of [
    { synthetic: false },
    { capacity: 129 },
    { capacity: 0 },
    { command: "ignored" },
    { baseUrl: "http://example.org" },
    { baseUrl: "https://user@example.org" },
    { baseUrl: "https://example.org/a" },
  ]) {
    f.write(bad)
    assert.throws(() => targetFile(f.path))
  }
  f.write()
  chmodSync(f.token, 0o644)
  assert.throws(() => targetFile(f.path))
  chmodSync(f.token, 0o600)
  symlinkSync(f.path, f.out)
  assert.throws(() => targetFile(f.out))
  assert.throws(() => journal(f.out))
  const log = journal(`${f.out}.new`)
  log.emit({ event: "begin" })
  log.emit({ event: "end" })
  log.close()
  assert.equal(statSync(`${f.out}.new`).mode & 0o777, 0o600)
  assert.throws(() => journal(`${f.out}.new`))
  assert.deepEqual(
    readFileSync(`${f.out}.new`, "utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x).row),
    [1, 2],
  )
})

test("ambiguous start only reads a receipt, failures reveal no response text", async () => {
  let calls = 0
  const records = []
  const client = {
    run: () => {
      calls++
      throw Object.assign(new Error(canary), { name: "Unconfirmed", key: canary })
    },
    recover: async () => undefined,
  }
  const result = await sample(client, "short", AbortSignal.timeout(500), (r) => records.push(r))
  assert.equal(calls, 1)
  assert.equal(result.outcome, "unknown")
  assert.ok(!JSON.stringify([...records, result]).includes(canary))
  for (const [code, status, operationId, expected] of [
    ["concurrency_limit", 429, canary, "concurrency_limit"],
    ["memory_pressure", 429, canary, "memory_pressure"],
    ["checkpoint_busy", 429, undefined, "checkpoint_busy"],
    ["checkpoint_busy", 429, canary, "other"],
    ["checkpoint_busy", 503, undefined, "other"],
    ["quota_unavailable", 503, canary, "quota_unavailable"],
    [canary, 429, undefined, "other"],
  ]) {
    const rejected = await sample(
      {
        run() {
          throw { status, code, operationId, message: canary }
        },
      },
      "excess",
      AbortSignal.timeout(500),
      () => {},
    )
    assert.equal(rejected.code, expected)
    assert.equal(
      rejected.outcome,
      code === "concurrency_limit" ? "excessRejected" : status === 429 ? "rejected" : "failure",
    )
    assert.ok(!JSON.stringify(rejected).includes(canary))
  }
})

const timing = { count: 3, errors: 1, totalUs: 150, maxUs: 100 }

test("checkpoint age follows verified capture through failure, with interval and run deltas", () => {
  const samples = checkpointSamples()
  const point = "2026-01-02T03:04:05.123456Z"
  const at = Date.parse(point)
  const op = { checkpoint: timing, lastCheckpointPoint: point, lastCheckpointFailed: false }
  const first = samples.observe({ ...op, checkpointPhase: "draining" }, at)
  assert.equal(first.checkpointPhase, "draining")
  assert.equal(first.checkpointPointAgeSeconds, 0)
  assert.equal(first.lastCheckpointFailed, false)
  assert.equal(samples.summary().checkpointFailureObserved, false)
  assert.equal(first.checkpointDelta, null)
  assert.equal(samples.summary().checkpointDelta, null)
  const failed = samples.observe(
    { ...op, lastCheckpointFailed: true, checkpoint: { ...timing, count: 4, errors: 2, totalUs: 180 } },
    at + 12999,
  )
  assert.equal(failed.lastCheckpointFailed, true)
  assert.equal(failed.checkpointPointAgeSeconds, 12)
  assert.equal(failed.checkpointMaxUs, 100)
  assert.deepEqual(failed.checkpointDelta, { count: 1, errors: 1, totalUs: 30 })
  const next = samples.observe(
    {
      ...op,
      lastCheckpointPoint: new Date(at + 13000).toISOString(),
      checkpoint: { count: 5, errors: 2, totalUs: 310, maxUs: 130 },
    },
    at + 14000,
  )
  assert.equal(next.checkpointPointAgeSeconds, 1)
  assert.deepEqual(next.checkpointDelta, { count: 1, errors: 0, totalUs: 130 })
  assert.deepEqual(samples.summary().checkpointDelta, { count: 2, errors: 1, totalUs: 160 })
  assert.equal(samples.summary().checkpointFailureObserved, true)

  const between = checkpointSamples()
  between.observe(op)
  between.observe({ ...op, checkpoint: { ...timing, count: 5, errors: 2, totalUs: 310 } })
  assert.equal(between.summary().checkpointFailureObserved, true)
  const missing = checkpointSamples()
  missing.observe({ lastCheckpointFailed: true })
  assert.equal(missing.summary().checkpointFailureObserved, true)
})

test("counter drops and restart signals invalidate the run delta but allow later intervals", () => {
  const op = { startupUs: 30, api: { count: 40 }, checkpoint: timing }
  for (const change of [
    { startupUs: 31 },
    { api: { count: 1 } },
    { checkpoint: { ...timing, maxUs: 90 } },
    { checkpoint: { ...timing, count: 2, errors: 0 } },
  ]) {
    const samples = checkpointSamples()
    samples.observe(op)
    const changed = { ...op, ...change }
    const row = samples.observe(changed)
    assert.equal(row.checkpointDelta, null)
    assert.equal(row.checkpointReset, true)
    assert.deepEqual(samples.observe(changed).checkpointDelta, { count: 0, errors: 0, totalUs: 0 })
    assert.equal(samples.summary().checkpointDelta, null)
    assert.equal(samples.summary().checkpointResets, 1)
  }
  const samples = checkpointSamples()
  samples.observe(op)
  const restarted = samples.observe({ startupUs: 22 })
  assert.equal(restarted.checkpointReset, true)
  assert.equal(restarted.checkpointCount, null)
  assert.equal(restarted.checkpointDelta, null)
})

test("legacy snapshots and untrusted fields cannot supply a service point or leak text", () => {
  const samples = checkpointSamples()
  samples.observe({ checkpoint: timing })
  for (const operator of [
    undefined,
    { snapshot: timing, lastSnapshotReadbackAt: new Date(0).toISOString() },
    { checkpointPhase: canary, lastCheckpointPoint: canary, lastCheckpointFailed: canary },
    { checkpoint: { ...timing, count: undefined } },
    { checkpoint: { count: canary, extra: canary }, lastCheckpointPoint: new Date(1000).toISOString() },
  ]) {
    const row = samples.observe(operator, 0)
    assert.equal(row.checkpointPhase, null)
    assert.equal(row.checkpointPointAgeSeconds, null)
    assert.equal(row.lastCheckpointFailed, null)
    assert.equal(row.checkpointCount, null)
    assert.equal(row.checkpointDelta, null)
    assert.equal(row.checkpointReset, null)
    assert.ok(!JSON.stringify([row, samples.summary()]).includes(canary))
    assert.equal(samples.observe({ checkpoint: timing }).checkpointDelta, null)
  }
})

test("checkpoint pressure stays in rejected starts, valid attempts and failures", async (t) => {
  const f = fixture(t)
  f.write({ capacity: 5 })
  const target = targetFile(f.path)
  const identity = { ...info, limits: { ...info.limits, concurrent: 5 } }
  const rows = []
  const codes = ["concurrency_limit", "concurrency_limit", "checkpoint_busy", "memory_pressure"]
  const controls = [
    { ...usage, operator: { snapshot: timing } },
    { ...usage, admissionPaused: true, operator: { checkpointPhase: "copying" } },
  ]
  const end = await exercise(
    { ...options([...args, "--seconds", "15"]), out: f.out },
    target,
    {
      run(_, { track }) {
        track("rejected")
        throw { status: 429, code: codes.shift(), message: canary }
      },
    },
    {
      info: () => identity,
      usage: () => controls.shift(),
    },
    (row) => rows.push(row),
    AbortSignal.timeout(2000),
  )
  assert.equal(rows[0].snapshotCount, 3)
  assert.equal(rows.find((r) => r.event === "control").checkpointPhase, "copying")
  const phase = rows.find((r) => r.event === "phase")
  assert.equal(phase.excessRejected, 0)
  assert.equal(phase.failures, 2)
  assert.equal(phase.elapsedMs.count, 2)
  for (const row of [phase, end]) {
    assert.equal(row.valid, 2)
    assert.equal(row.rejected, 4)
    assert.equal(row.checkpointBusy, 1)
  }
  assert.equal(end.errors, 2)
  assert.equal(end.complete, false)
  assert.ok(!JSON.stringify(rows).includes(canary))
  assert.deepEqual(readCheckpoint(`${f.out}.pending.json`, target, identity).pending, [])
})

test("no writes on failed preflight, including an active checkpoint", async () => {
  const plan = options([...args, "--seconds", "15"])
  let attempts = 0
  for (const change of [
    { runnerReady: false },
    { admin: false },
    { network: "other" },
    { image: "other" },
    { volumeId: "v" },
    { limits: { ...info.limits, concurrent: 2 } },
    { initial: { cleanupPending: 1 } },
    { initial: { admissionPaused: true, operator: { checkpointPhase: "draining" } } },
  ]) {
    const rows = []
    await assert.rejects(
      exercise(
        plan,
        { capacity: 1, image: info.image },
        {
          run: () => {
            attempts++
          },
        },
        {
          info: async () => ({ ...info, ...change }),
          usage: async () => ({ ...usage, ...change.initial }),
        },
        (row) => rows.push(row),
        AbortSignal.timeout(500),
      ),
    )
    if (change.initial?.admissionPaused) {
      assert.equal(rows[0].event, "blocked")
      assert.equal(rows[0].checkpointPhase, "draining")
    }
  }
  assert.equal(attempts, 0)
})

const finishedAt = "2026-01-02T03:04:05.123Z"
const job = {
  id: "private-job",
  operationId: "private-start",
  state: "running",
  image: info.image,
  network: "none",
  cpus: 1,
  memoryMB: 32,
  timeoutSeconds: 12,
}
const start = {
  id: job.operationId,
  action: "job.start",
  resourceId: job.id,
  state: "failed",
  finishedAt,
}
const cancel = { ...start, id: "private-stop", action: "job.cancel", state: "succeeded" }
const cleaned = { ...job, state: "canceled", cleanup: true, finishedAt }

for (const interrupt of ["start", "cancel"]) {
  test(`caller exit during ${interrupt} leaves durable keys for read-only reconciliation`, async (t) => {
    const f = fixture(t)
    f.write({ capacity: 2 })
    const target = targetFile(f.path)
    const identity = { ...info, limits: { ...info.limits, concurrent: 2 } }
    const path = `${f.out}.pending.json`
    // Stop at the SDK boundary before a reply, bypassing all JS finalizers.
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { exercise, journal, targetFile } from "./scripts/soak.mjs"
      import { readCheckpoint } from "./scripts/soak-checkpoint.mjs"
      const [file, out, interrupt] = process.argv.slice(1)
      const info = ${JSON.stringify(identity)}
      const target = targetFile(file)
      const log = journal(out, true)
      const run = crypto.randomUUID()
      log.emit({event: "begin", run})
      const rows = () => readCheckpoint(out + ".pending.json", target, info).pending
      let calls = 0
      const client = {
        run(intent, {key}) {
          if (rows()[calls++]?.start !== key) process.exit(2)
          if (interrupt === "start") process.exit(17)
          if (calls === 1) return new Promise(() => {})
          return ${JSON.stringify(job)}
        },
        cancel(id, {key}) {
          process.exit(calls === 2 && id === "private-job" && rows()[1].cancel === key ? 17 : 3)
        },
      }
      await exercise({out, duration: 15000, peak: 5000, rehearsal: true}, target, client,
        {info: () => info, usage: () => (${JSON.stringify(usage)})}, log.emit, AbortSignal.timeout(2000), run)
    `,
        f.path,
        f.out,
        interrupt,
      ],
      { cwd: new URL("../", import.meta.url), timeout: 5000, encoding: "utf8" },
    )
    assert.equal(child.status, 17)
    const raw = readFileSync(path, "utf8")
    const log = readFileSync(f.out, "utf8")
    assert.equal(JSON.parse(raw).run, JSON.parse(log.split("\n")[0]).run)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.doesNotMatch(raw, /private-|127\.0\.0\.1|command|token|PRIVATE-TEST-MARKER/)
    const { run, pending: rows } = readCheckpoint(path, target, identity)
    assert.deepEqual(
      rows.map((r) => r.sequence),
      interrupt === "start" ? [1] : [1, 2],
    )
    const keys = rows.flatMap((r) => (r.cancel ? [r.start, r.cancel] : [r.start]))
    assert.equal(new Set(keys).size, interrupt === "start" ? 1 : 3)
    const lookups = []
    let writes = 0
    const first = { ...start, id: "private-other-op", resourceId: "private-other-job" }
    const client = {
      origin: target.baseUrl,
      info: () => ({ ...identity, runnerReady: false }),
      usage: () => usage,
      run: () => writes++,
      cancel: () => writes++,
      recover({ key }) {
        lookups.push(key)
        return key === rows[0].start ? first : key === rows[1]?.start ? start : cancel
      },
      wait: (id) =>
        id === first.resourceId
          ? { ...cleaned, id, operationId: first.id, state: "timed_out", timeoutSeconds: 1 }
          : cleaned,
    }
    const report = await recoverSoak(path, target, client)
    assert.equal(report.run, run)
    assert.equal(report.clean, true)
    assert.equal(report.complete, false)
    assert.equal(report.qualifying, false)
    assert.deepEqual(
      report.checks,
      rows.map((r) => ({
        sequence: r.sequence,
        cancellation: !!r.cancel,
        cleaned: true,
      })),
    )
    assert.deepEqual(lookups, keys)
    assert.equal(writes, 0)
    assert.equal(readFileSync(path, "utf8"), raw)
    assert.equal(readFileSync(f.out, "utf8"), log)
    const output = child.stdout + child.stderr + log + JSON.stringify(report)
    for (const value of [...keys, canary, "private-", target.baseUrl]) assert(!output.includes(value))
  })
}

test("recovery checks the original scope before any receipt lookup and rejects unsafe snapshots", async (t) => {
  const f = fixture(t)
  const target = targetFile(f.path)
  const track = createCheckpoint(f.out, target, info, randomUUID())
  track(1).before("start")
  let reads = 0
  const client = { origin: target.baseUrl, info: () => info, recover: () => reads++ }
  for (const change of [
    { baseUrl: "https://other.example" },
    { token: "other" },
    { capacity: 2 },
    { image: "other" },
  ])
    await assert.rejects(recoverSoak(f.out, { ...target, ...change }, client))
  for (const change of [
    { admin: false },
    { volumeId: "other" },
    { credentialId: "other" },
    { authzVersion: "next" },
    { network: "other" },
    { projectId: "other" },
  ])
    await assert.rejects(recoverSoak(f.out, target, { ...client, info: () => ({ ...info, ...change }) }))
  assert.equal(reads, 0)
  await assert.rejects(readOnlyFetch(target.baseUrl, { method: "POST" }), /Read-only/)
  const read = (path = f.out) => readCheckpoint(path, target, info)
  assert.throws(() => createCheckpoint(f.out, target, info, randomUUID()))
  symlinkSync(f.out, `${f.out}.link`)
  assert.throws(() => read(`${f.out}.link`))
  chmodSync(f.out, 0o644)
  assert.throws(() => read())
  chmodSync(f.out, 0o600)
  const body = JSON.parse(readFileSync(f.out, "utf8"))
  for (const pending of [
    [],
    [...body.pending, ...body.pending],
    [{ sequence: 1, start: randomUUID() }],
  ]) {
    writeFileSync(f.out, JSON.stringify({ ...body, pending }))
    assert.throws(() => read())
  }
  writeFileSync(f.out, JSON.stringify(body))
  linkSync(f.out, `${f.out}.hard`)
  assert.throws(() => read())
})

test("missing, unrelated or unfinished records stay unresolved even with idle usage", async (t) => {
  const f = fixture(t)
  const target = targetFile(f.path)
  const entry = createCheckpoint(f.out, target, info, randomUUID())(1)
  const key = entry.before("start")
  entry.before("cancel")
  const client = {
    origin: target.baseUrl,
    info: () => info,
    usage: () => usage,
    wait: () => cleaned,
    recover: (ref) => (ref.key === key ? start : cancel),
  }
  const verify = (change) => recoverSoak(f.out, target, { ...client, ...change })
  let reads = 0
  assert.equal(
    (
      await verify({
        recover: () => {
          reads++
          throw Error(canary)
        },
      })
    ).unresolved,
    1,
  )
  assert.equal(reads, 2)
  for (const stop of [
    undefined,
    start,
    { ...cancel, state: "running" },
    { ...cancel, id: start.id },
    { ...cancel, resourceId: "other" },
  ])
    assert.equal((await verify({ recover: (ref) => (ref.key === key ? start : stop) })).unresolved, 1)
  for (const change of [
    { cleanup: false },
    { state: "recovery" },
    { state: "succeeded" },
    { operationId: "other" },
    { id: "other" },
    { volumeId: "v" },
    { finishedAt: undefined },
  ])
    assert.equal((await verify({ wait: () => ({ ...cleaned, ...change }) })).unresolved, 1)
  for (const change of [{ running: 1 }, { cleanupPending: 1 }])
    assert.equal((await verify({ usage: () => ({ ...usage, ...change }) })).clean, false)
  let running = true
  const report = await verify({
    recover: (ref) => (ref.key !== key ? cancel : running ? { ...start, state: "running" } : start),
    wait: () => {
      running = false
      return cleaned
    },
  })
  assert.equal(report.clean, true)
})

test("a lost reply leaves one unresolved key alongside a finished attempt, without replay", async (t) => {
  const f = fixture(t)
  f.write({ capacity: 2 })
  const target = targetFile(f.path)
  const identity = { ...info, limits: { ...info.limits, concurrent: 2 } }
  const path = `${f.out}.pending.json`
  const keys = []
  const rows = []
  const lookups = []
  const client = {
    run(_, { key }) {
      keys.push(key)
      throw Object.assign(new Error(canary), { name: "Unconfirmed", key })
    },
    recover({ key }) {
      lookups.push(key)
      return key === keys[0] ? undefined : start
    },
    job: () => cleaned,
    wait: () => cleaned,
  }
  const result = await exercise(
    { ...options([...args, "--seconds", "15"]), out: f.out },
    target,
    client,
    { info: () => identity, usage: () => usage },
    (row) => rows.push(row),
    AbortSignal.timeout(2000),
  )
  assert.equal(result.complete, false)
  assert.equal(result.unknown, 1)
  assert.equal(keys.length, 2)
  assert.deepEqual(lookups, keys)
  assert.deepEqual(readCheckpoint(path, target, identity).pending, [{ sequence: 1, start: keys[0] }])
  for (const value of [...keys, canary]) assert(!JSON.stringify(rows).includes(value))
})

test("a lost cancel keeps both keys, a definitive refusal keeps the start for cleanup", async (t) => {
  const f = fixture(t)
  const target = targetFile(f.path)
  for (const refused of [false, true]) {
    const path = `${f.out}.${refused}`
    const pending = createCheckpoint(path, target, info, randomUUID())(1)
    const keys = []
    const events = []
    const client = {
      run(_, { key }) {
        keys.push(key)
        return job
      },
      cancel(_, { key, track }) {
        keys.push(key)
        track(refused ? "rejected" : "unknown")
        if (refused) throw { status: 429, code: "checkpoint_busy" }
        throw Object.assign(new Error(canary), { name: "Unconfirmed", key })
      },
    }
    const result = await sample(
      client,
      "cancel",
      AbortSignal.timeout(2000),
      (r) => events.push(r),
      pending,
    )
    assert.equal(result.outcome, "unknown")
    assert.equal(keys.length, 2)
    assert.notEqual(keys[0], keys[1])
    assert.deepEqual(readCheckpoint(path, target, info).pending, [
      { sequence: 1, start: keys[0], ...(refused ? {} : { cancel: keys[1] }) },
    ])
    for (const value of [...keys, canary]) assert(!JSON.stringify([events, result]).includes(value))
  }
})

test("a refused start needs a terminal receipt and two entries cannot claim the same job", async (t) => {
  const f = fixture(t)
  const target = targetFile(f.path)
  const track = createCheckpoint(f.out, target, info, randomUUID())
  const key = track(1).before("start")
  track(2).before("start") // Excess probe at capacity one.
  const verify = (probe) =>
    recoverSoak(f.out, target, {
      origin: target.baseUrl,
      info: () => info,
      usage: () => usage,
      recover: (ref) => (ref.key === key ? start : probe),
      wait: () => cleaned,
    })
  const refused = { ...start, id: "private-probe", resourceId: "", error: "concurrency_limit" }
  assert.equal((await verify(refused)).clean, true)
  for (const probe of [
    undefined,
    start,
    { ...start, id: "another" },
    { ...refused, state: "running" },
    { ...refused, error: "unknown_outcome" },
  ])
    assert.equal((await verify(probe)).clean, false)
})

test("checkpoint I/O failure stops dispatch and preserves earlier in-flight work", async (t) => {
  const f = fixture(t)
  const target = targetFile(f.path)
  const track = createCheckpoint(f.out, target, info, randomUUID())
  const first = track(1).before("start")
  writeFileSync(`${f.out}.new`, "occupied")
  let writes = 0
  const result = await sample(
    { run: () => writes++ },
    "short",
    AbortSignal.timeout(500),
    () => {},
    track(2),
  )
  assert.equal(result.outcome, "unknown")
  assert.equal(writes, 0)
  assert.deepEqual(readCheckpoint(f.out, target, info).pending, [{ sequence: 1, start: first }])
})

// Opt in to the slower local protocol check. Never execute a supplied command.
test("built public SDK drives a disposable loopback protocol and scrubs the journal", {
  skip: process.env.SANDBOX_SOAK_PROTOCOL !== "1",
  timeout: 45000,
}, async (t) => {
  assert.ok(existsSync(new URL("../sdk/typescript/dist/index.js", import.meta.url)))
  const records = new Map(),
    keys = new Set()
  let firstHold,
    stale = false
  let running = 0,
    denied = 0,
    canceled = 0
  function finish(j, state, exitCode) {
    if (j.cleanup) return
    running--
    Object.assign(j, { state, exitCode, cleanup: true, finishedAt: new Date().toISOString() })
  }
  const server = createServer(async (req, res) => {
    const reply = (code, value) => {
      res.writeHead(code, { "Content-Type": "application/json" })
      res.end(JSON.stringify(value))
    }
    assert.equal(req.headers.authorization, `Bearer ${canary}`)
    if (req.url === "/v1/info") return reply(200, info)
    if (req.url === "/v1/usage") {
      const snapshot = { ...usage, running }
      if (firstHold && !stale && running && !firstHold.cleanup) {
        // Hold the reply until the measured occupant has already finished.
        // The SDK's wait poll may still be outstanding when this arrives.
        stale = true
        finish(firstHold, "succeeded", 0)
        return setTimeout(() => reply(200, snapshot), 330)
      }
      return reply(200, snapshot)
    }
    const job = records.get(req.url.split("/")[3])
    if (req.method === "GET") return reply(200, job)
    const key = req.headers["idempotency-key"]
    assert.ok(key && !keys.has(key))
    keys.add(key)
    const op = `op_${keys.size}`
    res.setHeader("X-Operation-Id", op)
    if (req.url.endsWith("/cancel")) {
      canceled++
      finish(job, "canceled", -1)
      return reply(200, job)
    }
    assert.equal(req.url, "/v1/jobs")
    let body = ""
    for await (const part of req) body += part
    const data = JSON.parse(body)
    assert.equal(data.volumeId, undefined)
    if (running) {
      denied++
      return reply(429, { error: { code: "concurrency_limit", message: canary } })
    }
    const { command, ...limits } = data
    const j = {
      ...limits,
      id: `job_${keys.size}`,
      operationId: op,
      createdAt: new Date().toISOString(),
      state: "running",
      exitCode: -1,
      stdout: canary,
      stderr: canary,
      truncated: false,
      cleanup: false,
      image: "synthetic",
      network: "none",
    }
    if (!firstHold && canceled && command[0] === "sleep" && command[1] === "6") firstHold = j
    running++
    records.set(j.id, j)
    const failed = command[2] === "exit 7"
    setTimeout(
      () =>
        finish(
          j,
          limits.timeoutSeconds === 1 ? "timed_out" : failed ? "failed" : "succeeded",
          failed ? 7 : 0,
        ),
      command[0] === "sleep" ? (canceled && command[1] === "6" ? 1800 : 750) : 120,
    ).unref()
    reply(202, j)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const f = fixture(t, `http://127.0.0.1:${server.address().port}`)
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL("soak.mjs", import.meta.url)),
      "--target",
      f.path,
      "--out",
      f.out,
      "--seconds",
      "15",
      "--allow-synthetic",
    ],
    { timeout: 40000 },
  )
  const data = readFileSync(f.out, "utf8")
  assert.ok(!(stdout + stderr + data).includes(canary))
  assert.ok(!data.includes("127.0.0.1"))
  for (const key of keys) assert.ok(!(data + stdout + stderr).includes(key))
  assert.equal(stale, true)
  assert.equal(denied, 1)
  assert.equal(canceled, 1)
  assert.equal(running, 0)
  const events = data
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row))
  const checkpoint = `${f.out}.pending.json`
  assert.deepEqual(readCheckpoint(checkpoint, targetFile(f.path), info), {
    run: events[0].run,
    pending: [],
  })
  assert.equal(events.at(-1).complete, true)
  assert.equal(events.at(-1).excessAccepted, 0)
  assert.equal(events.at(-1).excessRejected, 1)
  const peak = events.find((e) => e.event === "phase" && e.phase === "peak")
  assert.ok(peak.holdAttempts >= 2)
  assert.ok(peak.probeSample)
  assert.equal(peak.probeTimedOut, false)
  assert.equal(peak.excessAccepted, 0)
  assert.equal(peak.excessRejected, 1)
  assert.equal(events.filter((e) => e.event === "phase").length, 2)
  assert.ok(events.some((e) => e.outcome === "excessRejected"))
  const audit = await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL("audit-soak.mjs", import.meta.url)), "--rehearsal", f.out],
    { timeout: 5000 },
  )
  const result = JSON.parse(audit.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.qualifying, false)
})
