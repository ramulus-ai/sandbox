// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, randomUUID } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, writeSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { createCheckpoint } from "./soak-checkpoint.mjs"

const hour = 3600000
const help =
  "node scripts/soak.mjs --allow-synthetic --target FILE --out NEW.jsonl (--hours 24|48|72 or --seconds 15..900)"
const digest = (value) => createHash("sha256").update(value).digest("hex")
const ms = (value) => Math.max(0, Math.round(value))
function check(ok) {
  if (!ok) throw new Error("Invalid soak configuration or dedicated target")
}

export function privateText(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(s.isFile() && s.nlink === 1 && s.uid === process.getuid() && (s.mode & 0o077) === 0)
    check(s.size > 0 && s.size <= 8192)
    const bytes = Buffer.alloc(s.size + 1)
    check(readSync(fd, bytes) === s.size)
    return bytes.toString("utf8", 0, s.size).trim()
  } finally {
    closeSync(fd)
  }
}

export function targetFile(path) {
  const file = JSON.parse(privateText(path))
  check(
    file?.synthetic === true &&
      Object.keys(file).sort().join() === "baseUrl,capacity,image,synthetic,tokenFile",
  )
  const { baseUrl, capacity, image, tokenFile } = file
  check(Number.isInteger(capacity) && capacity >= 1 && capacity <= 128)
  check(typeof image === "string" && /^[a-zA-Z0-9_./:@-]{1,512}$/.test(image))
  const url = new URL(baseUrl)
  check(
    baseUrl === url.origin &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))),
  )
  const token = privateText(resolve(dirname(path), tokenFile))
  check(/^[!-~]{1,4096}$/.test(token))
  return { baseUrl, capacity, image, token }
}

export function options(args) {
  const { values: v } = parseArgs({
    args,
    options: {
      "allow-synthetic": { type: "boolean" },
      target: { type: "string" },
      out: { type: "string" },
      hours: { type: "string" },
      seconds: { type: "string" },
    },
  })
  check(
    v["allow-synthetic"] && v.target && v.out && (v.hours === undefined) !== (v.seconds === undefined),
  )
  const rehearsal = v.seconds !== undefined
  if (rehearsal) check(/^[1-9]\d{1,2}$/.test(v.seconds) && +v.seconds >= 15 && +v.seconds <= 900)
  else check(["24", "48", "72"].includes(v.hours))
  const duration = rehearsal ? +v.seconds * 1000 : +v.hours * hour
  return {
    target: v.target,
    out: v.out,
    rehearsal,
    duration,
    drain: rehearsal ? 15000 : 600000,
    peak: rehearsal ? Math.max(5000, duration / 12) : 300000,
    continuous: v.hours === "72",
  }
}

export function schedule(plan, capacity, elapsed) {
  if (elapsed < 0 || elapsed >= plan.duration) return
  const index = Math.floor(elapsed / hour)
  const end = Math.min(plan.duration, (index + 1) * hour)
  const peak = plan.continuous || elapsed >= end - plan.peak
  return {
    hour: index + 1,
    phase: peak ? "peak" : "steady",
    slots: peak ? capacity : Math.ceil((7 * capacity) / 10),
    start: peak && !plan.continuous ? end - plan.peak : index * hour,
    end: peak ? end : end - plan.peak,
  }
}

// Only fixed argv vectors. No caller input, mounts, volumes, templates or host commands.
const holdSeconds = 6
const jobs = {
  short: ["sh", "-c", "exit 0"],
  io: ["sh", "-c", 'printf sandbox > sample && test "$(cat sample)" = sandbox'],
  long: ["sleep", "4"],
  expectedFailure: ["sh", "-c", "exit 7"],
  timeout: ["sleep", "6"],
  cancel: ["sleep", "6"],
  hold: ["sleep", String(holdSeconds)],
  excess: ["sh", "-c", "exit 0"],
}

// A usage read can outlive a job. Only this peak's acknowledged holds can
// establish occupancy. Slow reads need a second full sample of the same jobs.
const peakPollMs = 250
export function peakWindow(capacity) {
  const held = new Map()
  let revision = 0,
    previousFull
  return {
    admit(id, started) {
      held.set(id, started)
      revision++
    },
    release(id) {
      if (held.delete(id)) revision++
    },
    begin() {
      return held.size === capacity ? revision : undefined
    },
    observe(version, running, readAt, now) {
      const confirmed = previousFull === revision
      previousFull = undefined
      if (version !== revision || running !== capacity) return
      const oldestHoldMs = now - Math.min(...held.values())
      const sampleAgeMs = now - readAt
      // Allow at least one control interval or a round trip for admission.
      // Do not infer time remaining from a late job response.
      if (oldestHoldMs + Math.max(peakPollMs, sampleAgeMs) >= holdSeconds * 1000)
        return { defer: "hold_expiring" }
      if (sampleAgeMs > peakPollMs && !confirmed) {
        previousFull = revision
        return { defer: "refresh" }
      }
      return { oldestHoldMs: ms(oldestHoldMs), sampleAgeMs: ms(sampleAgeMs), confirmed }
    },
  }
}

export function workload(index) {
  const n = (index * 7) % 20
  return n < 12 ? "short" : n < 17 ? "io" : n < 19 ? "long" : "expectedFailure"
}

export function jobIntent(kind) {
  if (!Object.hasOwn(jobs, kind)) throw new TypeError("Unknown workload")
  return { command: [...jobs[kind]], cpus: 1, memoryMB: 32, timeoutSeconds: kind === "timeout" ? 1 : 12 }
}

function matches(kind, job) {
  if (!job.cleanup) return false
  if (kind === "expectedFailure") return job.state === "failed" && job.exitCode === 7
  if (kind === "timeout") return job.state === "timed_out"
  if (kind === "cancel") return job.state === "canceled"
  return job.state === "succeeded" && job.exitCode === 0
}

function safeError(error) {
  if (error?.status === 429 && error.code === "checkpoint_busy" && error.operationId === undefined) {
    return { status: 429, code: "checkpoint_busy" }
  }
  const allowed = [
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
  ]
  return {
    status:
      Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : 0,
    code: allowed.includes(error?.code) ? error.code : "other",
  }
}

// Each mutation runs once. Resolve uncertain admission by read only, never by replay.
export async function sample(client, kind, signal, emit, pending) {
  const started = performance.now()
  const elapsed = () => ms(performance.now() - started)
  const intent = jobIntent(kind)
  const { timeoutSeconds } = intent
  let job
  let recovered = false
  let rejected = false
  function before(action) {
    // SDK tracking callbacks are advisory. A failed sync must prevent the POST.
    signal.throwIfAborted()
    rejected = false
    return {
      signal,
      key: pending?.before(action),
      track(phase) {
        rejected = phase === "rejected"
      },
    }
  }
  try {
    const options = before("start")
    try {
      job = await client.run(intent, options)
    } catch (error) {
      if (error.name !== "Unconfirmed") {
        const problem = safeError(error)
        if (pending && !rejected) return { ...problem, outcome: "unknown", elapsedMs: elapsed() }
        const capacity = problem.status === 429 && problem.code === "concurrency_limit"
        return {
          ...problem,
          outcome:
            kind === "excess" && capacity
              ? "excessRejected"
              : problem.status === 429
                ? "rejected"
                : "failure",
          elapsedMs: elapsed(),
        }
      }
      emit({ event: "uncertain", operation: "start" })
      const receipt = await client.recover(error, { signal, timeoutMs: 4000 })
      if (
        receipt?.action !== "job.start" ||
        !receipt.resourceId ||
        (error.operationId && error.operationId !== receipt.id)
      )
        return { outcome: "unknown", elapsedMs: elapsed() }
      job = await client.job(receipt.resourceId, { signal, force: true })
      if (job.id !== receipt.resourceId || job.operationId !== receipt.id)
        return { outcome: "unknown", elapsedMs: elapsed() }
      recovered = true
    }
    const admissionMs = elapsed()
    check(
      !job.volumeId &&
        job.network === "none" &&
        job.cpus === 1 &&
        job.memoryMB === 32 &&
        job.timeoutSeconds === timeoutSeconds,
    )
    emit({ event: "accepted", admissionMs, recovered, jobHash: digest(job.id) })
    if (kind === "cancel" && !recovered && job.state === "running") {
      await sleep(250, undefined, { signal })
      const options = before("cancel")
      try {
        const canceled = await client.cancel(job.id, options)
        check(canceled.id === job.id && canceled.operationId === job.operationId)
      } catch (error) {
        if (rejected) pending?.finish("cancel")
        throw error
      }
    }
    const final = await client.wait(job.id, { signal, timeoutMs: 30000 })
    const cleanup = final.cleanup && final.operationId === job.operationId && final.id === job.id
    const serviceMs = Date.parse(final.finishedAt) - Date.parse(final.createdAt)
    return {
      admissionMs,
      elapsedMs: elapsed(),
      serviceMs: Number.isFinite(serviceMs) && serviceMs >= 0 ? serviceMs : null,
      recovered,
      cleanup,
      outcome: !cleanup
        ? "unknown"
        : kind === "excess"
          ? "excessAccepted"
          : matches(kind, final)
            ? "matched"
            : "failure",
    }
  } catch (error) {
    return { ...safeError(error), outcome: "unknown", elapsedMs: elapsed() }
  }
}

export function histogram() {
  const bins = new Map()
  let count = 0
  return {
    add(value) {
      if (!Number.isFinite(value)) return
      count++
      bins.set(value, (bins.get(value) ?? 0) + 1)
    },
    result() {
      const sorted = [...bins.keys()].sort((a, b) => a - b)
      function percentile(p) {
        let remaining = Math.ceil((count * p) / 100)
        for (const n of sorted) {
          remaining -= bins.get(n)
          if (remaining <= 0) return n
        }
        return null
      }
      return { count, p50: percentile(50), p95: percentile(95), p99: percentile(99) }
    },
  }
}

function counters(slot) {
  return {
    slot,
    pending: 0,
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
    probeRefreshes: 0,
    probeExpirations: 0,
    probeSample: null,
    probeTimedOut: false,
    cleanupPeak: 0,
    admission: histogram(),
    elapsed: histogram(),
  }
}

function summary(c, span) {
  const { slot, pending, admission, elapsed, ...counts } = c
  return {
    event: "phase",
    ...slot,
    ...counts,
    spanMs: span,
    confirmedPerSecond: span > 0 ? (c.confirmed * 1000) / span : null,
    admissionMs: admission.result(),
    elapsedMs: elapsed.result(),
  }
}

const counter = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null)

function checkpointReset(before, after) {
  if (!before) return null
  // A restart can also remove the optional timing entirely.
  if (before.startupUs !== null && after.startupUs !== null && before.startupUs !== after.startupUs)
    return true
  if (before.apiCount !== null && after.apiCount !== null && after.apiCount < before.apiCount)
    return true
  if (!before.timing || !after.timing) return null
  return Object.keys(after.timing).some((key) => after.timing[key] < before.timing[key])
}

function checkpointDelta(from, to) {
  return {
    count: to.count - from.count,
    errors: to.errors - from.errors,
    totalUs: to.totalUs - from.totalUs,
  }
}

// The server omits checkpoint timings before the first request. Never assume a zero baseline.
export function checkpointSamples() {
  let previous, baseline, latest
  let resets = 0,
    failureObserved = false,
    runDelta = null
  return {
    observe(operator, at = Date.now()) {
      const { checkpoint, checkpointPhase, lastCheckpointPoint, lastCheckpointFailed } = operator ?? {}
      const age = typeof lastCheckpointPoint === "string" ? at - Date.parse(lastCheckpointPoint) : NaN
      const timing = {
        count: counter(checkpoint?.count),
        errors: counter(checkpoint?.errors),
        totalUs: counter(checkpoint?.totalUs),
        maxUs: counter(checkpoint?.maxUs),
      }
      const current = {
        startupUs: counter(operator?.startupUs),
        apiCount: counter(operator?.api?.count),
        timing: Object.values(timing).includes(null) ? null : timing,
      }
      const reset = checkpointReset(previous, current)
      if (reset) resets++
      const delta = reset === false ? checkpointDelta(previous.timing, timing) : null
      // A later good copy cannot erase an observed failure between controls.
      if (lastCheckpointFailed === true || delta?.errors > 0) failureObserved = true
      if (!previous) baseline = current.timing
      else if (!delta) baseline = null
      runDelta = baseline && delta ? checkpointDelta(baseline, timing) : null
      previous = current
      latest = {
        checkpointPhase: ["draining", "copying"].includes(checkpointPhase) ? checkpointPhase : null,
        checkpointPointAgeSeconds: age >= 0 ? Math.floor(age / 1000) : null,
        lastCheckpointFailed: typeof lastCheckpointFailed === "boolean" ? lastCheckpointFailed : null,
        checkpointCount: timing.count,
        checkpointErrors: timing.errors,
        checkpointTotalUs: timing.totalUs,
        checkpointMaxUs: timing.maxUs,
      }
      return { ...latest, checkpointDelta: delta, checkpointReset: reset }
    },
    summary() {
      return {
        ...latest,
        checkpointDelta: runDelta,
        checkpointResets: resets,
        checkpointFailureObserved: failureObserved,
      }
    },
  }
}

function controlFields(u, checkpoints) {
  return {
    running: u.running,
    cleanupPending: u.cleanupPending,
    admissionPaused: u.admissionPaused,
    backupConfigured: u.backupConfigured,
    backupOnline: u.backupOnline,
    backupErrors: u.backupErrors,
    oldestChangeSeconds: counter(u.operator?.oldestChangeSeconds),
    snapshotMaxUs: counter(u.operator?.snapshot?.maxUs),
    snapshotCount: counter(u.operator?.snapshot?.count),
    ...checkpoints.observe(u.operator),
  }
}

export async function exercise(plan, target, client, monitor, emit, signal, run = randomUUID()) {
  const { capacity } = target
  const read = () => ({ force: true, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
  const info = await monitor.info(read())
  check(
    info.admin &&
      !info.volumeId &&
      info.runnerReady &&
      info.network === "none" &&
      info.image === target.image &&
      info.limits.concurrent === capacity &&
      info.limits.timeoutSeconds >= 12 &&
      info.limits.memoryMB >= 32,
  )
  const before = await monitor.usage(read())
  const checkpoints = checkpointSamples()
  const ready = !before.running && !before.cleanupPending && !before.admissionPaused
  emit({ event: ready ? "ready" : "blocked", ...controlFields(before, checkpoints) })
  check(ready)
  const track = createCheckpoint(`${plan.out}.pending.json`, target, info, run)
  const start = performance.now()
  emit({ event: "started" })
  const now = () => performance.now() - start
  const active = new Set()
  const phases = []
  let current,
    halt = false,
    broken = false,
    sequence = 0,
    mix = 0,
    controlAt = 0,
    nextStart = 0
  let valid = 0,
    errors = 0,
    unknown = 0,
    expected = 0,
    observedHours = 0
  let injected = 0,
    peak
  function launch(c, kind) {
    const id = ++sequence
    const label = { hour: c.slot.hour, phase: c.slot.phase, kind, sequence: id }
    const report = (record) => emit({ ...label, ...record })
    const normal = ["short", "io", "long"].includes(kind)
    if (normal) {
      valid++
      c.valid++
    }
    if (kind === "hold" || kind === "excess") c.controls++
    c.pending++
    c.attempts++
    const holders = kind === "hold" ? peak : undefined
    const started = now()
    if (holders) c.holdAttempts++
    report({ event: "submit", offsetMs: ms(started) })
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(45000)])
    const pending = track(id)
    const task = sample(
      client,
      kind,
      deadline,
      (record) => {
        if (record.event === "accepted") {
          c.admitted++
          holders?.admit(id, started)
          // Stop new writes immediately, even while waiting for cleanup.
          if (kind === "excess") {
            c.excessAccepted++
            halt = true
          }
        }
        report(record)
      },
      pending,
    )
      .then((result) => {
        report({ event: "result", ...result })
        const outcome = result.outcome
        if (outcome !== "unknown") pending.finish("start")
        if (normal) {
          c.admission.add(result.admissionMs)
          c.elapsed.add(result.elapsedMs)
        }
        if (outcome === "excessRejected") {
          c.excessRejected++
          return
        }
        if (outcome === "matched") {
          if (normal) c.confirmed++
          else if (kind !== "hold") {
            c.expected++
            expected++
          }
          return
        }
        if (outcome === "unknown") {
          c.unknown++
          unknown++
          halt = true
        }
        if (outcome === "rejected") {
          c.rejected++
          if (result.code === "checkpoint_busy") c.checkpointBusy++
          nextStart = Math.max(nextStart, now() + 1000)
        }
        if (outcome === "excessAccepted" || [401, 403].includes(result.status)) halt = true
        if (normal) {
          errors++
          c.failures++
        } else broken = true
      })
      .catch(() => {
        halt = true
        broken = true
      })
      .finally(() => {
        holders?.release(id)
        c.pending--
        active.delete(task)
      })
    active.add(task)
  }
  async function control(c) {
    const t = now()
    const version = peak?.begin()
    const u = await monitor.usage(read())
    emit({
      event: "control",
      offsetMs: ms(t),
      readMs: ms(now() - t),
      phase: c?.slot.phase ?? "drain",
      hour: c?.slot.hour,
      ...controlFields(u, checkpoints),
    })
    if (
      u.admissionPaused ||
      u.running > capacity ||
      u.cleanupPending ||
      u.backupErrors ||
      (u.backupConfigured && !u.backupOnline)
    ) {
      broken = true
      if (u.admissionPaused || u.running > capacity || u.cleanupPending) halt = true
    }
    if (c) {
      c.cleanupPeak = Math.max(c.cleanupPeak, u.cleanupPending)
      c.peakObserved = Math.max(c.peakObserved, u.running)
      const at = now()
      if (
        peak &&
        at < Math.min(c.slot.end, c.slot.start + 2 * holdSeconds * 1000) &&
        !halt &&
        !signal.aborted
      ) {
        const sample = peak.observe(version, u.running, t, at)
        if (sample?.defer === "refresh") c.probeRefreshes++
        else if (sample?.defer === "hold_expiring") c.probeExpirations++
        else if (sample && active.size === capacity) {
          c.probeSample = sample
          peak = undefined
          launch(c, "excess")
        }
      }
    }
    return u
  }
  try {
    while (!halt && !signal.aborted && now() < plan.duration) {
      const t = now()
      const slot = schedule(plan, capacity, t)
      if (!slot) break
      if (!current || current.slot.start !== slot.start) {
        if (current?.slot.hour !== slot.hour) injected = 0
        current = counters(slot)
        phases.push(current)
        peak = slot.phase === "peak" ? peakWindow(capacity) : undefined
        controlAt = t
        emit({ event: "phaseStart", ...slot, offsetMs: ms(t) })
      }
      // Never turn a sustained load into a full hour of replacement holds.
      if (peak && t - slot.start >= 2 * holdSeconds * 1000) {
        current.probeTimedOut = true
        peak = undefined
        broken = true
      }
      while (
        active.size < slot.slots &&
        now() >= nextStart &&
        now() < slot.end &&
        !halt &&
        !signal.aborted
      ) {
        let kind
        if (peak) kind = "hold"
        else if (injected < 2) kind = injected++ === 0 ? "timeout" : "cancel"
        else kind = workload(mix++)
        launch(current, kind)
      }
      if (t >= controlAt) {
        await control(current)
        controlAt = now() + (peak ? peakPollMs : plan.rehearsal ? 1000 : 15000)
      }
      await sleep(Math.max(1, Math.min(100, slot.end - now())), undefined, { signal })
    }
  } catch (error) {
    halt = true
    emit({ event: "controlFailure", ...safeError(error) })
  } finally {
    await Promise.allSettled(active)
  }
  const cutoff = now()
  for (const phase of phases) {
    const { slot } = phase
    if (slot.phase === "peak" && !phase.probeSample && cutoff >= slot.end) phase.probeTimedOut = true
    if (slot.phase === "peak" && phase.excessRejected === 1) observedHours++
    emit(summary(phase, ms(Math.min(cutoff, slot.end) - slot.start)))
  }
  const end = plan.duration + plan.drain
  let last
  if (!halt && !signal.aborted) {
    while (now() < end) {
      await control()
      await sleep(Math.max(1, Math.min(end - now(), plan.rehearsal ? 1000 : 15000)), undefined, {
        signal,
      })
    }
    last = await control()
  }
  const clean = last?.running === 0 && last.cleanupPending === 0
  const checkpoint = checkpoints.summary()
  const complete =
    !checkpoint.checkpointFailureObserved &&
    !broken &&
    !halt &&
    !signal.aborted &&
    clean &&
    valid > 0 &&
    errors * 1000 < valid &&
    unknown === 0 &&
    observedHours === Math.ceil(plan.duration / hour) &&
    phases.length === Math.ceil(plan.duration / hour) * (plan.continuous ? 1 : 2) &&
    phases.every((c) => c.peakObserved >= c.slot.slots && (plan.rehearsal || c.valid > 0))
  const result = {
    event: "end",
    complete,
    rejected: phases.reduce((sum, c) => sum + c.rejected, 0),
    checkpointBusy: phases.reduce((sum, c) => sum + c.checkpointBusy, 0),
    ...checkpoint,
    valid,
    errors,
    unknown,
    expected,
    observedHours,
    excessAccepted: phases.reduce((sum, c) => sum + c.excessAccepted, 0),
    excessRejected: phases.reduce((sum, c) => sum + c.excessRejected, 0),
    clean,
    elapsedMs: ms(now()),
  }
  emit(result)
  return result
}

export function journal(path, syncResults = false) {
  const fd = openSync(
    path,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_NOFOLLOW,
    0o600,
  )
  let index = 0
  return {
    emit(record) {
      const line = Buffer.from(
        `${JSON.stringify({ row: ++index, utc: new Date().toISOString(), ...record })}\n`,
      )
      check(writeSync(fd, line) === line.length)
      if (
        (syncResults && record.event === "result") ||
        ["begin", "control", "uncertain", "phase", "end", "aborted"].includes(record.event)
      )
        fsyncSync(fd)
    },
    close() {
      closeSync(fd)
    },
  }
}

export async function loadClient() {
  // Use the SDK workspace's public ESM entry without a root package dependency.
  const root = new URL("../sdk/typescript/", import.meta.url)
  const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"))
  const { SandboxClient } = await import(new URL(manifest.exports["."].import, root))
  return SandboxClient
}

export async function main(args) {
  const plan = options(args)
  const target = targetFile(plan.target)
  const SandboxClient = await loadClient()
  const connect = () => new SandboxClient(target.token, { baseUrl: target.baseUrl })
  const client = connect()
  const monitor = connect()
  // Persist the result before removing the attempt's keys from the sidecar.
  const log = journal(plan.out, true)
  const run = randomUUID()
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  const timer = setTimeout(stop, plan.duration + plan.drain + 90000)
  try {
    log.emit({
      event: "begin",
      run,
      node: process.version,
      capacity: target.capacity,
      imageHash: digest(target.image),
      rehearsal: plan.rehearsal,
      durationMs: plan.duration,
      drainMs: plan.drain,
      continuous: plan.continuous,
    })
    const result = await exercise(plan, target, client, monitor, log.emit, controller.signal, run)
    if (!result.complete) process.exitCode = 1
    console.log(JSON.stringify(result))
  } catch (error) {
    log.emit({ event: "aborted", ...safeError(error) })
    throw error
  } finally {
    clearTimeout(timer)
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    client.close()
    monitor.close()
    log.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Soak stopped. Check the private target, SDK build and new output path.")
    console.error(help)
    process.exitCode = 1
  })
}
