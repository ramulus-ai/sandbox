// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { auditTeam } from "./audit-team.mjs"
import { recoverTeam } from "./recover-soak-team.mjs"
import { exerciseTeam, pacedFetch, teamIdentity, teamSample, teamTarget } from "./soak-team.mjs"
import { createCheckpoint, readCheckpoint, teamScope } from "./soak-team-checkpoint.mjs"

import { image, permissions, targets, workloadFixture } from "./soak-team-fixture.mjs"
import { verifyTeamUsage } from "./soak-team-usage-fixture.mjs"

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), "queue-load-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
test("team workload requires separate organization, project and private credential pairs", async (t) => {
  const dir = await folder(t)
  const baseUrl = "https://control.example"
  const file = join(dir, "target.json")
  for (const [i, target] of targets.entries())
    await writeFile(join(dir, target.tokenFile), String(i).repeat(64), { mode: 0o600 })
  for (const mutation of [
    { organizationId: targets[0].organizationId },
    { projectId: "alpha" },
    { tokenFile: "alpha.key" },
    { capacity: 0 },
    { image: "tag" },
    { projectId: ".." },
    { command: "arbitrary" },
  ]) {
    await writeFile(
      file,
      JSON.stringify({
        baseUrl,
        synthetic: true,
        projects: [targets[0], { ...targets[1], ...mutation }],
      }),
      { mode: 0o600 },
    )
    assert.throws(() => teamTarget(file))
  }
  await writeFile(file, JSON.stringify({ baseUrl, synthetic: true, projects: targets }), { mode: 0o600 })
  assert.equal(teamTarget(file).accounts.length, 2)
})
test("aborted pacing slots do not send requests or block the next reader", async () => {
  const starts = []
  const send = pacedFetch((id) => {
    starts.push([id, performance.now()])
  })
  const first = send(1, {})
  const skipped = send(2, { signal: AbortSignal.abort() })
  const last = send(3, {})
  await Promise.all([first, assert.rejects(skipped), last])
  assert.deepEqual(
    starts.map(([id]) => id),
    [1, 3],
  )
  assert.ok(starts[1][1] - starts[0][1] >= 100)
})

test("any target mismatch stops both writers before admission", async () => {
  let writes = 0
  const accounts = targets.map((target, i) => ({
    target,
    client: {
      queue: {
        projects: async () => ({
          items: [
            { ...target, permissions, authzVersion: "version", roles: [], volumeIds: [], backupIds: [] },
          ],
        }),
        submit: () => {
          writes++
        },
        usage: async () => ({ unknown: i, reservedMicros: 0, blocked: false }),
      },
      info: async () => ({
        projectId: target.projectId,
        authzVersion: "version",
        network: "none",
        admin: false,
        features: ["queue"],
        image,
        isolation: "dedicated",
        credentialId: target.projectId,
        limits: { memoryMB: 32, cpus: 1, timeoutSeconds: 12, concurrent: 1 },
      }),
    },
  }))
  await assert.rejects(exerciseTeam({ rehearsal: true }, accounts, () => {}, AbortSignal.timeout(1000)))
  assert.equal(writes, 0)
})
test("unconfirmed submissions only recover by receipt and never replay writes", async () => {
  let calls = 0
  const log = []
  const client = {
    queue: {
      submit: () => {
        calls++
        throw Object.assign(new Error("sensitive"), { name: "Unconfirmed", key: "sensitive" })
      },
    },
    recover: () => ({ action: "run.cancel", resourceId: "other", state: "succeeded" }),
  }
  const result = await teamSample(client, "io", AbortSignal.timeout(1500), (r) => log.push(r))
  assert.equal(calls, 1)
  assert.equal(result.outcome, "unknown")
  assert.equal(JSON.stringify([result, log]).includes("sensitive"), false)
})
test("a team timeout needs an acknowledged start and a cleaned three-second grant", async () => {
  let request
  const queue = {
    submit(intent) {
      request = intent
      return {
        ...intent,
        runId: "r",
        operationId: "op",
        jobId: "j",
        nodeId: "n",
        state: "timed_out",
        cleanup: true,
        createdAt: "2026-02-01T00:00:00Z",
        startedAt: "2026-02-01T00:00:01Z",
        finishedAt: "2026-02-01T00:00:03Z",
      }
    },
  }
  const result = await teamSample({ queue }, "timeout", AbortSignal.timeout(500), () => {})
  assert.equal(result.outcome, "matched")
  assert.equal(result.executionMs, 2000)
  assert.deepEqual(request, {
    cpus: 1,
    memoryMB: 32,
    queueSeconds: 30,
    command: ["sleep", "6"],
    timeoutSeconds: 3,
  })
})

test("queue expiry does not satisfy runtime timeout and unknown durations halt the load", async () => {
  for (const [reason, expected] of [
    ["queue_expired", "failure"],
    [undefined, "failure"],
    ["unknown_duration", "unknown"],
  ]) {
    const client = {
      queue: {
        submit: () => ({
          state: "timed_out",
          runId: "r",
          operationId: "op",
          cleanup: true,
          reason,
          createdAt: "2026-02-01T00:00:00Z",
          finishedAt: "2026-02-01T00:00:30Z",
        }),
      },
    }
    const result = await teamSample(client, "timeout", AbortSignal.timeout(500), () => {})
    assert.equal(result.outcome, expected)
  }
})

test("a rejected recovery read leaves the preceding write unresolved", async () => {
  const client = {
    queue: {
      submit: () => {
        throw Object.assign(new Error("private"), { name: "Unconfirmed" })
      },
    },
    recover: () => Promise.reject(Object.assign(new Error("revoked"), { status: 403 })),
  }
  const result = await teamSample(client, "short", AbortSignal.timeout(1000), () => {})
  assert.deepEqual(result, { outcome: "unknown" })
})

test("a cancellation receipt is separate from submission and a changed revision must be observed", async () => {
  let writes = 0,
    reads = 0
  const queued = {
    state: "queued",
    runId: "r",
    operationId: "start",
    createdAt: "2026-01-01T00:00:00Z",
    revision: "1",
    cleanup: false,
  }
  const client = {
    recover: () => ({ id: "stop", action: "run.cancel", resourceId: "r", state: "succeeded" }),
    queue: {
      submit: () => queued,
      cancel: (id, revision) => {
        assert.equal(id, "r")
        assert.equal(revision, String(writes + 1))
        writes++
        if (writes === 1)
          throw Object.assign(new Error("stale"), { status: 412, code: "revision_mismatch" })
        throw Object.assign(new Error("lost"), { name: "Unconfirmed", operationId: "stop" })
      },
      get: () => {
        if (++reads === 1) throw Object.assign(new Error("temporary"), { status: 503 })
        if (reads === 2) return queued
        return reads === 3
          ? { ...queued, revision: "2" }
          : {
              ...queued,
              state: "canceled",
              revision: "3",
              cleanup: true,
              finishedAt: "2026-01-01T00:00:01Z",
            }
      },
    },
  }
  const events = []
  const result = await teamSample(client, "cancel", AbortSignal.timeout(3000), (r) => events.push(r))
  assert.equal(result.outcome, "matched")
  assert.equal(writes, 2)
  assert.equal(reads, 5)
  assert.equal(events.filter((e) => e.event === "readRetry").length, 1)
  assert.equal(events.filter((e) => e.event === "conflict").length, 1)
  assert.deepEqual(
    events.filter((e) => e.event === "uncertain"),
    [{ event: "uncertain", action: "run.cancel" }],
  )
})

function recoveryAccounts() {
  return targets.map((target) => ({
    target,
    client: {
      info: async () => ({
        projectId: target.projectId,
        credentialId: `private-${target.projectId}`,
        authzVersion: "version",
        network: "none",
        features: ["queue"],
        image,
        isolation: "dedicated",
        limits: { memoryMB: 32, cpus: 1, timeoutSeconds: 12, concurrent: 1 },
      }),
      queue: {
        projects: async () => ({
          items: [
            { ...target, permissions, authzVersion: "version", roles: [], volumeIds: [], backupIds: [] },
          ],
        }),
        usage: async () => ({ unknown: 0, reservedMicros: 0, blocked: false }),
      },
    },
  }))
}

test("continuous team traffic requires hardware on both projects before any submission", async () => {
  const accounts = recoveryAccounts()
  const plan = { duration: 72 * 3600000, drain: 600000, continuous: true, rehearsal: false }
  const events = []
  let writes = 0
  const submit = async () => {
    writes++
    throw failure(401)
  }
  for (const { client } of accounts) client.queue.submit = submit
  for (const { client } of accounts) {
    await assert.rejects(
      exerciseTeam(plan, accounts, (event) => events.push(event), AbortSignal.timeout(500)),
    )
    assert.equal(writes, 0)
    const info = client.info
    client.info = async () => ({ ...(await info()), isolation: "hardware" })
  }
  for (const invalid of [
    { continuous: false },
    { duration: 48 * 3600000 },
    { rehearsal: true },
    { drain: 10 },
  ]) {
    await assert.rejects(
      exerciseTeam({ ...plan, ...invalid }, accounts, () => {}, AbortSignal.timeout(500)),
    )
  }
  assert.equal(writes, 0)
  const cancel = new AbortController()
  await assert.rejects(
    exerciseTeam(
      plan,
      accounts,
      (event) => {
        if (event.event === "result" && event.project === 1) cancel.abort()
        events.push(event)
      },
      cancel.signal,
    ),
    { name: "AbortError" },
  )
  assert.equal(writes, 2)
  assert.deepEqual(
    events.filter((row) => row.event === "phaseStart").map((row) => [row.phase, row.start, row.end]),
    [
      ["peak", 0, 3600000],
      ["peak", 0, 3600000],
    ],
  )
  assert.equal(
    events.some((row) => row.complete === true),
    false,
  )
})

test("a withdrawn hardware policy stops both callers before the next hour", async (t) => {
  const accounts = recoveryAccounts(),
    events = []
  let now = 0,
    writes = 0
  t.mock.method(performance, "now", () => now)
  for (const [i, { client }] of accounts.entries()) {
    const info = client.info
    client.info = async () => ({
      ...(await info()),
      isolation: i && now >= 3600000 ? "dedicated" : "hardware",
    })
    client.queue.submit = async (intent) => {
      writes++
      return {
        ...intent,
        runId: randomUUID(),
        operationId: randomUUID(),
        jobId: randomUUID(),
        nodeId: randomUUID(),
        state: "timed_out",
        cleanup: true,
        createdAt: "2026-01-01T00:00:00Z",
        startedAt: "2026-01-01T00:00:01Z",
        finishedAt: "2026-01-01T00:00:03Z",
      }
    }
  }
  let completed = 0
  const result = await exerciseTeam(
    { duration: 72 * 3600000, drain: 600000, continuous: true, rehearsal: false },
    accounts,
    (event) => {
      events.push(event)
      if (event.event === "result" && ++completed === 2) now = 3600000
      if (event.event === "control") now += 600000
    },
    AbortSignal.timeout(2000),
  )
  assert.deepEqual(
    events.filter((e) => e.event === "identity"),
    [{ event: "identity", hour: 2, verified: false, offsetMs: 3600000 }],
  )
  assert.equal(writes, 2)
  assert.equal(result.halted, true)
  assert.equal(result.complete, false)
})

const originForTest = "https://control.example"
const admission = {
  runId: "private-run",
  operationId: "private-admission",
  state: "queued",
  revision: "1",
  createdAt: "2026-02-01T00:00:00Z",
  cleanup: false,
}
const cleaned = {
  ...admission,
  state: "canceled",
  revision: "2",
  cleanup: true,
  finishedAt: "2026-02-01T00:00:01Z",
}
const receipt = {
  id: admission.operationId,
  action: "run.submit",
  resourceId: admission.runId,
  state: "succeeded",
}
const failure = (status) => Object.assign(new Error("private"), { status })

test("lost POST uses the original receipt through transient lookup and delayed run visibility", async (t) => {
  const path = join(await folder(t), "pending")
  const track = createCheckpoint(path, "scope")
  const events = []
  let calls = 0,
    lookups = 0,
    reads = 0,
    original
  const client = {
    queue: {
      submit: (_, { key }) => {
        calls++
        original = key
        assert.equal(readCheckpoint(path, "scope")[0].submit, key)
        throw Object.assign(new Error("lost"), { name: "Unconfirmed", key })
      },
      get: () => {
        if (++reads === 1) throw failure(404)
        if (reads === 2) throw failure(503)
        return {
          ...cleaned,
          state: "succeeded",
          startedAt: admission.createdAt,
          jobId: "private-job",
          nodeId: "private-node",
          cpus: 1,
          memoryMB: 32,
          timeoutSeconds: 12,
        }
      },
    },
    recover: ({ key }, { timeoutMs }) => {
      assert.equal(key, original)
      assert.equal(timeoutMs, 70000)
      if (++lookups === 1) throw failure(0)
      return receipt
    },
  }
  const result = await teamSample(
    client,
    "short",
    AbortSignal.timeout(4000),
    (e) => events.push(e),
    track(0, 1),
  )
  assert.equal(result.outcome, "matched")
  assert.deepEqual([calls, lookups, reads], [1, 2, 3])
  assert.deepEqual(readCheckpoint(path, "scope"), [])
  assert.doesNotMatch(JSON.stringify([events, result]), /private/)
  assert(!JSON.stringify(events).includes(original))
})

test("a process exit at cancel dispatch leaves both keys available only for scoped reads", async (t) => {
  const path = join(await folder(t), "pending")
  const accounts = recoveryAccounts()
  const identities = await Promise.all(
    accounts.map(({ client, target }) => teamIdentity(client, target)),
  )
  const scope = teamScope(originForTest, accounts, identities)
  const script = `
    import { teamSample } from "./scripts/soak-team.mjs"
    import { createCheckpoint, readCheckpoint } from "./scripts/soak-team-checkpoint.mjs"
    const [path, scope] = process.argv.slice(1)
    const track = createCheckpoint(path, scope)
    const queue = {
      submit: (_, {key}) => {
        if (readCheckpoint(path,scope)[0].submit !== key) process.exit(2)
        return ${JSON.stringify(admission)}
      },
      cancel: (_, __, {key}) => {
        process.exit(readCheckpoint(path,scope)[0].cancel === key ? 17 : 3)
      }
    }
    await teamSample({queue}, "cancel", AbortSignal.timeout(2000), () => {}, track(0, 5))
  `
  await assert.rejects(
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, path, scope], {
      cwd: new URL("../", import.meta.url),
    }),
    { code: 17 },
  )
  const raw = await readFile(path, "utf8")
  assert.doesNotMatch(raw, /private|sleep|command|token|alpha|control\.example/)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const [row] = readCheckpoint(path, scope)
  const { client } = accounts[0]
  let calls = 0
  client.recover = ({ key }) => {
    calls++
    if (key === row.submit) return receipt
    assert.equal(key, row.cancel)
    return { ...receipt, action: "run.cancel", id: "private-cancel" }
  }
  client.queue.get = () => cleaned
  const verify = () => recoverTeam(path, originForTest, accounts)
  await assert.rejects(recoverTeam(path, "https://other.example", accounts))
  const profile = accounts[1].client.info
  accounts[1].client.info = async () => ({ ...(await profile()), credentialId: "changed" })
  await assert.rejects(verify())
  accounts[1].client.info = profile
  assert.equal(calls, 0)
  const result = await verify()
  assert.equal(result.clean, true)
  assert.equal(result.complete, false)
  assert.equal(calls, 2)
  assert.deepEqual(result.checks, [{ project: 0, sequence: 5, cancellation: true, cleaned: true }])
  for (const value of [row.submit, row.cancel, "private"])
    assert(!JSON.stringify(result).includes(value))
  client.queue.usage = () => ({ unknown: 0, reservedMicros: 1 })
  assert.equal((await verify()).clean, false)
  client.queue.get = () => ({ ...cleaned, operationId: "private-cancel" })
  assert.equal((await verify()).unresolved, 1)
  client.queue.get = () => admission
  assert.equal((await recoverTeam(path, originForTest, accounts, AbortSignal.timeout(40))).unresolved, 1)
  client.queue.get = () => {
    throw failure(403)
  }
  assert.equal((await verify()).unresolved, 1)
  client.recover = () => {
    throw failure(401)
  }
  assert.equal((await verify()).unresolved, 1)
  assert.equal(await readFile(path, "utf8"), raw)
})

test("failed persistence prevents dispatch and unsafe checkpoint files are refused", async (t) => {
  const path = join(await folder(t), "pending")
  const track = createCheckpoint(path, "scope")
  assert.throws(() => createCheckpoint(path, "scope"))
  await writeFile(`${path}.new`, "occupied")
  let writes = 0
  const client = { queue: { submit: () => writes++ } }
  const result = await teamSample(client, "short", AbortSignal.timeout(500), () => {}, track(0, 1))
  assert.equal(writes, 0)
  assert.equal(result.outcome, "unknown")
  await symlink(path, `${path}.link`)
  assert.throws(() => readCheckpoint(`${path}.link`, "scope"))
  await chmod(path, 0o644)
  assert.throws(() => readCheckpoint(path, "scope"))
  await chmod(path, 0o600)
  await writeFile(path, "x".repeat(65537))
  assert.throws(() => readCheckpoint(path, "scope"))
})

test("unresolved admissions stop both projects early, retain keys and still drain", async (t) => {
  const out = join(await folder(t), "journal")
  const accounts = recoveryAccounts()
  const events = []
  let writes = 0
  for (const { client } of accounts) {
    client.queue.submit = (_, { key }) => {
      writes++
      throw Object.assign(new Error("lost"), { name: "Unconfirmed", key })
    }
    client.recover = () => receipt
    client.queue.get = () => {
      throw failure(403)
    }
  }
  const plan = { rehearsal: true, baseUrl: originForTest, out, duration: 15000, peak: 5000, drain: 50 }
  const result = await exerciseTeam(plan, accounts, (e) => events.push(e), AbortSignal.timeout(2000))
  assert.equal(writes, 2)
  assert.equal(result.complete, false)
  assert.ok(result.halted && result.loadMs < plan.duration)
  const drain = events.filter((e) => e.phase === "drain")
  assert.ok(drain.length >= 2)
  assert.ok(drain.at(-1).offsetMs >= result.loadMs + plan.drain)
  assert.equal(drain.at(-1).projects.length, 2)
  assert.equal(result.clean, false)
  const { pending } = JSON.parse(await readFile(`${out}.pending.json`, "utf8"))
  assert.equal(pending.length, 2)
  for (const { submit } of pending) assert(!JSON.stringify(events).includes(submit))
  assert.doesNotMatch(JSON.stringify(events), /private|alpha|bravo|sleep/)
})

// Real admissions, receipts, authorizations and mTLS. Node reports use fixed
// outcomes and never execute commands. No existing schema or service is used.
test("two organizations over HTTPS and three authenticated node identities", {
  skip: process.env.SANDBOX_TEAM_PROTOCOL !== "1",
  timeout: 90000,
}, async (t) => {
  const connectionString = process.env.SANDBOX_TEST_DATABASE_URL
  assert.ok(connectionString, "Set a dedicated disposable database")
  const dir = await folder(t)
  const { pool, close, Scheduler, withNode, getRequestListener, createApp, tls, credentials, opts } =
    await workloadFixture(dir, connectionString)
  let server
  try {
    const scheduler = new Scheduler(pool)
    const serve = async (peers) => {
      const inventory = {
        bootId: "boot",
        attempts: [],
        images: [image],
        runtime: "dedicated",
        storage: true,
        defaultDeny: true,
        hardQuota: true,
      }
      let cursor = 0,
        lost = false,
        stale = 0
      const pending = new Map()
      async function finish(send, attemptId, outcome) {
        await new Promise((resolve) => setTimeout(resolve, 2))
        const result = await send({
          action: "finish",
          attemptId,
          completion: { outcome, durationMs: 1, cleanupReceipt: randomUUID(), cleanupMs: 1 },
        })
        assert.equal(result.accepted, true)
      }
      let app, listenerError
      const exercise = async (req) => {
        const path = new URL(req.url).pathname
        const response = await app.fetch(req)
        if (req.method !== "POST") return response
        if (response.status === 412) stale++
        if (response.status !== 202) return response
        const run = await response.clone().json()
        if (path.endsWith("/cancel")) {
          const { send, attemptId } = pending.get(run.runId)
          await finish(send, attemptId, "canceled")
          pending.delete(run.runId)
          return response
        }
        const index = run.projectId === "alpha" ? 2 * (cursor++ % 2) : 1
        const send = peers[index]
        assert.equal(await send({ action: "heartbeat", inventory }), "ready")
        const offer = await send({ action: "claim" })
        assert.equal(offer?.runId, run.runId)
        const { attemptId } = offer
        const grant = await send({ action: "authorizeStart", attemptId })
        const started = await send({ action: "started", attemptId, jobId: randomUUID() })
        assert.equal(started.accepted, true)
        assert.equal(started.value.supportsExecutionStart, true)
        if (grant.command[0] === "sleep" && grant.command[1] === "6" && grant.timeoutSeconds !== 3)
          pending.set(run.runId, { send, attemptId })
        else {
          await finish(
            send,
            attemptId,
            grant.timeoutSeconds === 3
              ? "timed_out"
              : grant.command[2] === "exit 7"
                ? "failed"
                : "succeeded",
          )
          if (!lost && grant.timeoutSeconds !== 3) {
            lost = true
            return Response.json(
              { error: { code: "unknown_outcome", message: "test" } },
              { status: 503 },
            )
          }
        }
        return response
      }
      const listener = getRequestListener(async (req) => {
        try {
          return await exercise(req)
        } catch (error) {
          listenerError = error
          return new Response(null, { status: 500 })
        }
      })
      server = createServer(tls[0].server, listener)
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const baseUrl = `https://127.0.0.1:${server.address().port}`
      app = await createApp({ ...opts, origin: baseUrl })
      const file = join(dir, "target.json"),
        log = join(dir, "log.jsonl")
      await writeFile(file, JSON.stringify({ baseUrl, synthetic: true, projects: targets }), {
        mode: 0o600,
      })
      // The actual CLI must reject both dedicated pools before a 72-hour write.
      const refused = join(dir, "dedicated-refusal.jsonl")
      await assert.rejects(
        promisify(execFile)(
          process.execPath,
          [
            fileURLToPath(new URL("./soak-team.mjs", import.meta.url)),
            "--target",
            file,
            "--out",
            refused,
            "--hours",
            "72",
            "--allow-synthetic",
          ],
          {
            env: {
              PATH: process.env.PATH,
              TMPDIR: dir,
              NODE_EXTRA_CA_CERTS: join(dir, "peer0", "ca.crt"),
            },
            timeout: 12000,
          },
        ),
        { code: 1 },
      )
      assert.deepEqual(
        (await readFile(refused, "utf8"))
          .trim()
          .split("\n")
          .map(JSON.parse)
          .map((r) => r.event),
        ["begin", "aborted"],
      )
      assert.equal((await pool.query("SELECT count(*)::int AS total FROM sc_runs")).rows[0].total, 0)
      try {
        await promisify(execFile)(
          process.execPath,
          [
            fileURLToPath(new URL("./soak-team.mjs", import.meta.url)),
            "--target",
            file,
            "--out",
            log,
            "--seconds",
            "15",
            "--allow-synthetic",
          ],
          {
            env: {
              PATH: process.env.PATH,
              TMPDIR: dir,
              NODE_EXTRA_CA_CERTS: join(dir, "peer0", "ca.crt"),
            },
            timeout: 60000,
          },
        )
      } catch (error) {
        throw listenerError ?? error
      }
      if (listenerError) throw listenerError
      const audited = auditTeam(log, { rehearsal: true })
      assert.equal(audited.ok, true, JSON.stringify(audited))
      const raw = await readFile(log, "utf8")
      const rows = raw.trim().split("\n").map(JSON.parse)
      const result = rows.at(-1)
      for (const token of credentials) assert(!raw.includes(token))
      for (const word of [
        baseUrl,
        "org_alpha",
        "org_bravo",
        "Idempotency-Key",
        "worker0",
        "worker1",
        "worker2",
        "exit 7",
      ])
        assert(!raw.includes(word))
      assert.equal(result.complete, true)
      assert.equal(result.productionVerified, false)
      assert.equal(result.reportedNodes, 3)
      assert.equal(result.clean, true)
      assert.equal(pending.size, 0)
      assert.ok(stale >= 2)
      assert.equal(rows.filter((r) => r.event === "conflict").length, stale)
      for (const phase of rows.filter((r) => r.event === "phase")) {
        assert.equal(phase.confirmed, phase.valid)
        assert.equal(phase.admitted, phase.cleaned)
        assert.equal(phase.confirmedPerSecond, (phase.confirmed * 1000) / (phase.end - phase.start))
      }
      assert.equal(rows.filter((r) => r.event === "uncertain").length, 1)
      const totals = await pool.query(
        "SELECT count(*)::int AS runs,count(*) FILTER (WHERE NOT cleanup)::int AS pending FROM sc_runs",
      )
      assert.equal(totals.rows[0].pending, 0)
      assert.equal(audited.runs, totals.rows[0].runs)
      assert.equal(totals.rows[0].runs, rows.filter((r) => r.event === "accepted").length)
      assert.equal(totals.rows[0].runs, rows.filter((r) => r.event === "submit").length)
      for (const project of result.projects) {
        assert.ok(project.valid > 0)
        assert.equal(project.unknown + project.failures + project.rejected + project.unexpected, 0)
      }
      // The protocol fixture emulates a v1 worker that omits the new clock.
      const usage = await verifyTeamUsage(pool, targets, log, rows)
      for (const row of usage) assert.equal(row.observedStarts, 0)
      t.diagnostic(
        JSON.stringify({
          runs: totals.rows[0].runs,
          stale,
          reportedNodes: result.reportedNodes,
          projects: result.projects,
          pending: 0,
          synthetic: true,
        }),
      )
    }
    await withNode(scheduler, tls[0], (a) =>
      withNode(scheduler, tls[1], (b) => withNode(scheduler, tls[2], (c) => serve([a, b, c]))),
    )
  } finally {
    server?.closeAllConnections()
    if (server) await new Promise((done) => server.close(done))
    await close()
  }
})
