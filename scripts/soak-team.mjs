// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, randomUUID } from "node:crypto"
import { dirname, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { histogram, jobIntent, journal, options, privateText, schedule, workload } from "./soak.mjs"
import { createCheckpoint, teamScope } from "./soak-team-checkpoint.mjs"

const hour = 3600000
const hash = (value) => createHash("sha256").update(value).digest("hex")
const ms = (value) => Math.max(0, Math.round(value))
const id = (value) =>
  typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) && value !== "." && value !== ".."
const terminal = new Set(["succeeded", "failed", "timed_out", "canceled", "interrupted"])
const known = new Set(["queued", "assigned", "running", "canceling", "recovery", ...terminal])
const permissions = ["runs:read", "runs:submit", "runs:cancel", "usage:read"]
function check(ok) {
  if (!ok) throw new Error("Invalid team exercise or inconsistent control response")
}

export function teamTarget(file) {
  const target = JSON.parse(privateText(file))
  check(target?.synthetic === true && Object.keys(target).sort().join() === "baseUrl,projects,synthetic")
  const { baseUrl, projects } = target
  const url = new URL(baseUrl)
  check(
    baseUrl === url.origin &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))),
  )
  check(Array.isArray(projects) && projects.length === 2)
  const accounts = projects.map((p) => {
    check(p && Object.keys(p).sort().join() === "capacity,image,organizationId,projectId,tokenFile")
    check(
      id(p.projectId) &&
        id(p.organizationId) &&
        Number.isInteger(p.capacity) &&
        p.capacity > 0 &&
        p.capacity <= 128,
    )
    check(
      typeof p.image === "string" &&
        /^sha256:[0-9a-f]{64}$/.test(p.image) &&
        typeof p.tokenFile === "string",
    )
    const token = privateText(resolve(dirname(file), p.tokenFile))
    check(/^[0-9a-f]{64}$/.test(token))
    return { ...p, token }
  })
  for (const field of ["projectId", "organizationId", "token"])
    check(accounts[0][field] !== accounts[1][field])
  return { baseUrl, accounts }
}

// The control plane admits 600 requests per minute per actor. Space every
// exchange, including receipt reads, within the same account budget.
export function pacedFetch(request) {
  let ready = Promise.resolve(),
    next = 0
  return async (url, options) => {
    // Serialize dispatch times, not responses. Recompute the next slot after
    // each wakeup so a stalled event loop cannot release queued calls at once.
    const acquire = ready.then(async () => {
      const wait = Math.ceil(next - performance.now())
      if (wait > 0) await sleep(wait, undefined, { signal: options.signal })
      options.signal?.throwIfAborted()
      next = performance.now() + 110
    })
    ready = acquire.catch(() => {})
    await acquire
    return request(url, options)
  }
}

export async function teamIdentity(client, target, signal) {
  const { items, nextCursor } = await client.queue.projects({ signal })
  const project = items[0]
  check(
    !nextCursor &&
      items.length === 1 &&
      project.projectId === target.projectId &&
      project.organizationId === target.organizationId,
  )
  check(
    !project.volumeIds.length &&
      !project.backupIds.length &&
      !project.roles.length &&
      project.permissions.length === permissions.length &&
      permissions.every((p) => project.permissions.includes(p)),
  )
  const profile = await client.info({ force: true, signal })
  check(
    profile.projectId === target.projectId &&
      profile.authzVersion === project.authzVersion &&
      !profile.admin &&
      !profile.volumeId &&
      profile.features.includes("queue") &&
      ["dedicated", "hardware"].includes(profile.isolation) &&
      profile.image === target.image &&
      profile.network === "none" &&
      profile.limits.cpus >= 1 &&
      profile.limits.memoryMB >= 32 &&
      profile.limits.timeoutSeconds >= 12 &&
      profile.limits.concurrent === target.capacity,
  )
  return {
    isolation: profile.isolation,
    authzVersion: project.authzVersion,
    credential: profile.credentialId,
  }
}

async function preflight(client, target, signal) {
  const identity = await teamIdentity(client, target, signal)
  const usage = await client.queue.usage({ signal })
  check(!usage.blocked && !usage.unknown && usage.reservedMicros === 0)
  return identity
}

export function cleanedRun(run) {
  return run.cleanup === true && terminal.has(run.state) && Number.isFinite(Date.parse(run.finishedAt))
}

// Receipt and run visibility can lag independently after a restart. Keep the
// original sample deadline across both stages and all subsequent polls.
export async function retryRead(read, signal, emit, visibility = false) {
  let pause = 200
  for (;;) {
    signal.throwIfAborted()
    try {
      return await read()
    } catch (error) {
      const status = error?.status
      if (
        !(
          [0, 408, 429].includes(status) ||
          (visibility && status === 404) ||
          (Number.isInteger(status) && status >= 500 && status < 600)
        )
      )
        throw error
      emit?.({ event: "readRetry", status })
      await sleep(Math.max(pause, error.retryAfterMs ?? 0), undefined, { signal })
      pause = Math.min(1500, pause * 2)
    }
  }
}

export async function receiptFor(client, action, reference, signal, emit) {
  const receipt = await retryRead(
    () => client.recover(reference, { signal, timeoutMs: 70000 }),
    signal,
    emit,
    true,
  )
  check(
    receipt?.action === action &&
      receipt.state === "succeeded" &&
      receipt.id &&
      receipt.resourceId &&
      (!reference.operationId || receipt.id === reference.operationId),
  )
  return receipt
}

async function write(client, action, dispatch, signal, emit, pending, admission) {
  signal.throwIfAborted()
  const key = randomUUID()
  // Tracker callbacks are advisory. Persist before calling the SDK so an I/O
  // error prevents dispatch. Leave time to look up a hung POST by its key.
  pending?.before(action, key)
  try {
    return await dispatch({ key, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
  } catch (error) {
    if (error?.name !== "Unconfirmed") {
      if (
        Number.isInteger(error?.status) &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      )
        pending?.finish(action)
      throw error
    }
    emit({ event: "uncertain", action })
    try {
      const receipt = await receiptFor(client, action, error, signal, emit)
      if (admission)
        check(receipt.resourceId === admission.runId && receipt.id !== admission.operationId)
      const run = await retryRead(
        () => client.queue.get(receipt.resourceId, { signal }),
        signal,
        emit,
        true,
      )
      check(
        run.runId === receipt.resourceId && run.operationId === (admission?.operationId ?? receipt.id),
      )
      return run
    } catch {
      // A denied read is not a definitive rejection of the preceding write.
      throw new Error("Admission unresolved")
    }
  }
}

const expected = { cancel: "canceled", timeout: "timed_out", expectedFailure: "failed" }
export async function teamSample(client, kind, signal, emit, pending) {
  const start = performance.now()
  const intent = { ...jobIntent(kind), queueSeconds: 30 }
  // The team deadline includes the worker handoff, engine startup and
  // cleanup reserve. Keep sleep(6) longer than the entire grant.
  if (kind === "timeout") intent.timeoutSeconds = 3
  let accepted
  try {
    accepted = await write(
      client,
      "run.submit",
      (options) => client.queue.submit(intent, options),
      signal,
      emit,
      pending,
    )
  } catch (error) {
    const status = error?.status
    if (Number.isInteger(status) && status >= 400 && status < 500 && status !== 408)
      return {
        outcome: "rejected",
        status,
        stop: [401, 403, 404].includes(status) || error.code === "budget_exceeded",
      }
    return { outcome: "unknown" }
  }
  const admissionMs = ms(performance.now() - start)
  const { runId, operationId } = accepted
  emit({ event: "accepted", runHash: hash(runId), admissionMs })
  let run = accepted,
    canceled = false,
    staleRevision,
    attempts = 0,
    pause = 200
  for (;;) {
    check(
      run.runId === runId && run.operationId === operationId && !run.volumeId && known.has(run.state),
    )
    if (run.cleanup) {
      const dispatched = !!(run.startedAt && run.jobId && run.nodeId)
      const submitted = Date.parse(run.createdAt),
        started = Date.parse(run.startedAt),
        finished = Date.parse(run.finishedAt)
      check(
        cleanedRun(run) &&
          finished >= submitted &&
          (!dispatched ||
            (started >= submitted &&
              started <= finished &&
              run.cpus === 1 &&
              run.memoryMB === 32 &&
              run.timeoutSeconds === intent.timeoutSeconds)),
      )
      if (run.reason !== "unknown_duration") pending?.finish("run.submit")
      const matched =
        run.state === (expected[kind] ?? "succeeded") && (kind === "cancel" ? canceled : dispatched)
      return {
        outcome: run.reason === "unknown_duration" ? "unknown" : matched ? "matched" : "failure",
        state: run.state,
        // These control-plane instants let the offline reader match each
        // wait and cleanup interval without disclosing a run ID or command.
        createdAt: new Date(submitted).toISOString(),
        ...(dispatched && { startedAt: new Date(started).toISOString() }),
        finishedAt: new Date(finished).toISOString(),
        admissionMs,
        elapsedMs: ms(performance.now() - start),
        ...(dispatched
          ? { nodeHash: hash(run.nodeId), queueMs: started - submitted, executionMs: finished - started }
          : {}),
        cleanup: true,
      }
    }
    if (
      kind === "cancel" &&
      !canceled &&
      attempts < 3 &&
      run.revision !== staleRevision &&
      ["queued", "assigned", "running"].includes(run.state)
    ) {
      attempts++
      try {
        await write(
          client,
          "run.cancel",
          (options) => client.queue.cancel(runId, run.revision, options),
          signal,
          emit,
          pending,
          accepted,
        )
        canceled = true
      } catch (error) {
        // A rejected precondition has no effect. Re-read the same run before
        // deciding whether a new cancellation intent is still applicable.
        if (error?.status !== 412 || error.code !== "revision_mismatch") throw error
        staleRevision = run.revision
        emit({ event: "conflict", action: "run.cancel" })
      }
    }
    await sleep(pause, undefined, { signal })
    pause = Math.min(1500, Math.ceil(pause * 1.5))
    const next = await retryRead(() => client.queue.get(runId, { signal }), signal, emit, true)
    check(BigInt(next.revision) >= BigInt(run.revision))
    run = next
  }
}

// Keep only counters, latency bins and the active requests. The journal
// preserves the original sequence across overlapping projects and phases.
function stage(slot) {
  return {
    slot,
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
    admissionMs: histogram(),
    queueMs: histogram(),
    executionMs: histogram(),
    elapsedMs: histogram(),
  }
}

function teamPlan(plan) {
  if (plan.rehearsal) return check(!plan.continuous)
  check(
    plan.drain === 600000 &&
      (plan.continuous ? plan.duration === 72 * hour : plan.duration === 48 * hour),
  )
}

function unchanged(before, after) {
  return (
    before.credential === after?.credential &&
    before.authzVersion === after?.authzVersion &&
    before.isolation === after?.isolation
  )
}

export async function exerciseTeam(plan, accounts, emit, signal, stop = signal) {
  teamPlan(plan)
  check(
    accounts.length === 2 &&
      accounts[0].target.projectId !== accounts[1].target.projectId &&
      accounts[0].target.organizationId !== accounts[1].target.organizationId,
  )
  const identities = await Promise.all(
    accounts.map(({ client, target }) => preflight(client, target, signal)),
  )
  check(identities[0].credential !== identities[1].credential)
  if (plan.continuous) check(identities.every((entry) => entry.isolation === "hardware"))
  const track = plan.out
    ? createCheckpoint(`${plan.out}.pending.json`, teamScope(plan.baseUrl, accounts, identities))
    : undefined
  const groups = accounts.map(({ client, target }, index) => ({
    client,
    target,
    index,
    active: new Set(),
    phases: [],
    nodes: new Set(),
    mix: 0,
    injected: 0,
    cooldown: 0,
  }))
  emit({
    event: "ready",
    projects: groups.map(({ target, index }) => ({
      index,
      projectHash: hash(target.projectId),
      organizationHash: hash(target.organizationId),
      image: target.image,
      capacity: target.capacity,
      isolation: identities[index].isolation,
    })),
  })
  let halt = false,
    sequence = 0
  const started = performance.now(),
    now = () => performance.now() - started
  emit({ event: "started", offsetMs: 0 })
  function launch(group, phase, kind) {
    const seq = ++sequence
    const regular = !Object.hasOwn(expected, kind)
    phase.attempts++
    if (regular) phase.valid++
    const label = {
      project: group.index,
      sequence: seq,
      kind,
      phase: phase.slot.phase,
      hour: phase.slot.hour,
    }
    const report = (row) => {
      if (row.event === "accepted") phase.admitted++
      emit({ ...label, ...row })
    }
    report({ event: "submit", offsetMs: ms(now()) })
    const limit = AbortSignal.any([signal, AbortSignal.timeout(70000)])
    const task = teamSample(group.client, kind, limit, report, track?.(group.index, seq))
      .catch(() => ({ outcome: "unknown" }))
      .then((result) => {
        report({ event: "result", ...result })
        if (result.nodeHash) group.nodes.add(result.nodeHash)
        if (result.outcome === "unknown" || result.stop) halt = true
        if (result.outcome === "unknown") phase.unknown++
        if (result.outcome === "rejected") {
          phase.rejected++
          group.cooldown = now() + 1000
        }
        if (result.cleanup) phase.cleaned++
        if (regular) {
          for (const key of ["admissionMs", "queueMs", "executionMs", "elapsedMs"])
            phase[key].add(result[key])
          if (result.outcome !== "matched") phase.failures++
          else phase.confirmed++
        } else if (result.outcome === "matched") {
          phase.expected++
          if (kind === "cancel" || kind === "timeout") phase.injections++
        } else phase.unexpected++
      })
      .catch(() => {
        halt = true
      })
      .finally(() => group.active.delete(task))
    group.active.add(task)
    phase.highWater = Math.max(phase.highWater, group.active.size)
  }
  const enough = () => !halt && !signal.aborted && !stop.aborted
  let loadMs,
    verifiedHour = 1
  try {
    while (enough() && now() < plan.duration) {
      // Check both scopes before either caller starts the next hardware hour.
      // Holds from the preceding hour can still be active, so only refresh identity.
      if (plan.continuous && now() >= verifiedHour * hour) {
        const limit = AbortSignal.any([signal, AbortSignal.timeout(70000)])
        const fresh = await Promise.all(
          accounts.map(({ client, target }) =>
            retryRead(() => teamIdentity(client, target, limit), limit).catch(() => null),
          ),
        )
        const verified = fresh.every((entry, i) => unchanged(identities[i], entry))
        emit({ event: "identity", hour: ++verifiedHour, verified, offsetMs: ms(now()) })
        if (!verified || now() >= verifiedHour * hour) halt = true
        continue
      }
      for (const group of groups) {
        const t = now()
        if (plan.continuous && t >= verifiedHour * hour) break
        const slot = schedule(plan, group.target.capacity, t)
        if (!slot) break
        let phase = group.phases.at(-1)
        if (!phase || phase.slot.start !== slot.start) {
          if (phase?.slot.hour !== slot.hour) group.injected = 0
          phase = stage(slot)
          group.phases.push(phase)
          emit({ event: "phaseStart", project: group.index, ...slot, offsetMs: ms(t) })
        }
        while (
          group.active.size < slot.slots &&
          now() >= group.cooldown &&
          now() < slot.end &&
          enough()
        ) {
          const kind =
            group.injected < 2 ? (group.injected++ === 0 ? "timeout" : "cancel") : workload(group.mix++)
          launch(group, phase, kind)
        }
      }
      await sleep(75, undefined, { signal })
    }
  } finally {
    loadMs = Math.min(plan.duration, now())
    await Promise.allSettled(groups.flatMap((g) => [...g.active]))
  }
  const end = loadMs + plan.drain
  let clean = false
  while (!signal.aborted) {
    const status = await Promise.all(
      groups.map(async ({ client }) => {
        try {
          return await client.queue.usage({ signal })
        } catch {
          return null
        }
      }),
    )
    clean = status.every((u) => u?.reservedMicros === 0 && u.unknown === 0)
    emit({
      event: "control",
      phase: "drain",
      offsetMs: ms(now()),
      projects: status.map(
        (u) =>
          u && {
            unknown: u.unknown,
            reservedMicros: u.reservedMicros,
            blocked: u.blocked,
          },
      ),
    })
    if (now() >= end) break
    await sleep(Math.min(plan.rehearsal ? 1500 : 15000, Math.ceil(end - now())), undefined, { signal })
  }
  if (enough() && clean) {
    for (const { index, client, target } of groups) {
      const after = await preflight(client, target, signal).catch(() => null)
      if (!unchanged(identities[index], after)) halt = true
    }
  }
  const nodes = new Set()
  let good = enough() && clean
  const projects = groups.map(({ index, phases, nodes: used }) => {
    let valid = 0,
      failures = 0,
      unknown = 0,
      rejected = 0,
      cleaned = 0,
      unexpected = 0
    for (const row of phases) {
      const { slot, admissionMs, queueMs, executionMs, elapsedMs, ...totals } = row
      emit({
        event: "phase",
        project: index,
        ...slot,
        ...totals,
        confirmedPerSecond: (row.confirmed * 1000) / (slot.end - slot.start),
        admissionMs: admissionMs.result(),
        queueMs: queueMs.result(),
        executionMs: executionMs.result(),
        elapsedMs: elapsedMs.result(),
      })
      valid += row.valid
      failures += row.failures
      unknown += row.unknown
      rejected += row.rejected
      cleaned += row.cleaned
      unexpected += row.unexpected
      if (
        row.admitted !== row.cleaned ||
        row.attempts !== row.admitted + row.rejected ||
        (!plan.rehearsal && (!row.valid || row.highWater !== slot.slots))
      )
        good = false
    }
    for (const node of used) nodes.add(node)
    const injections = phases.reduce((sum, p) => sum + p.injections, 0)
    if (
      injections < 2 * Math.ceil(plan.duration / hour) ||
      !used.size ||
      !valid ||
      unknown ||
      unexpected ||
      failures * 1000 >= valid ||
      phases.length !== (plan.continuous ? 1 : 2) * Math.ceil(plan.duration / hour)
    )
      good = false
    return { index, valid, failures, unknown, rejected, cleaned, unexpected, nodeCount: used.size }
  })
  const result = {
    event: "end",
    complete: good && (plan.rehearsal || nodes.size >= 3),
    rehearsal: plan.rehearsal,
    projects,
    reportedNodes: nodes.size,
    clean: clean && projects.every((p) => !p.unknown),
    loadMs: ms(loadMs),
    halted: !enough(),
    elapsedMs: ms(now()),
    productionVerified: false,
  }
  emit(result)
  return result
}

export async function main(args) {
  const plan = options(args)
  teamPlan(plan)
  const { baseUrl, accounts } = teamTarget(plan.target)
  const { SandboxClient } = await import("../sdk/typescript/dist/index.js")
  const output = journal(plan.out)
  const controller = new AbortController()
  const admissions = new AbortController()
  const stop = () => admissions.abort()
  const timer = setTimeout(() => controller.abort(), plan.duration + plan.drain + 150000)
  const instances = []
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    output.emit({
      event: "begin",
      run: randomUUID(),
      type: "team",
      node: process.version,
      durationMs: plan.duration,
      drainMs: plan.drain,
      rehearsal: plan.rehearsal,
      continuous: plan.continuous,
    })
    for (const target of accounts) {
      const client = new SandboxClient(target.token, {
        baseUrl,
        projectId: target.projectId,
        fetch: pacedFetch(globalThis.fetch),
      })
      instances.push({ target, client })
    }
    const result = await exerciseTeam(
      { ...plan, baseUrl },
      instances,
      output.emit,
      controller.signal,
      admissions.signal,
    )
    if (!result.complete) process.exitCode = 1
    console.log(JSON.stringify(result))
  } catch (error) {
    output.emit({ event: "aborted" })
    throw error
  } finally {
    clearTimeout(timer)
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    for (const { client } of instances) client.close()
    output.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Team exercise stopped. Check the dedicated accounts, SDK build and private journal.")
    console.error(
      "node scripts/soak-team.mjs --allow-synthetic --target FILE --out NEW.jsonl (--hours 48|72 or --seconds 15..900)",
    )
    process.exitCode = 1
  })
}
