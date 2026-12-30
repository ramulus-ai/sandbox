// SPDX-License-Identifier: AGPL-3.0-only
// Opt in only on a disposable Linux Docker host. All three node processes
// belong to a single synthetic trust domain, with separate state and keys.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { request } from "node:http"
import { createServer } from "node:https"
import { createServer as tcp } from "node:net"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { workloadFixture } from "./soak-team-fixture.mjs"
import { reportProbes } from "./soak-team-probes.mjs"
import { verifyTeamUsage } from "./soak-team-usage-fixture.mjs"

const host = "127.0.0.1"
const file = (name) => fileURLToPath(new URL(name, import.meta.url))
const hash = (id) => createHash("sha256").update(id).digest("hex")

async function listen(server) {
  server.listen(0, host)
  await once(server, "listening")
  return server.address().port
}

async function port() {
  const server = tcp()
  const value = await listen(server)
  await new Promise((resolve) => server.close(resolve))
  return value
}

function launch(bin, args, env) {
  const child = spawn(bin, args, { env, stdio: "ignore" })
  const exit = new Promise((resolve) => {
    child.once("error", () => resolve(-1))
    child.once("exit", (code, signal) => resolve(signal ?? code))
  })
  return async (kill = false) => {
    const sent = child.kill(kill ? "SIGKILL" : "SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000)
    try {
      const status = await exit
      assert.ok(sent, "Unexpected process exit")
      assert.equal(status, kill ? "SIGKILL" : 0)
    } finally {
      clearTimeout(timer)
    }
  }
}

async function until(read) {
  for (let i = 0; i < 100; i++) {
    if (await read()) return
    await sleep(100)
  }
  throw new Error("Timed out waiting for the control plane or node")
}

// Drop the first two committed replies. The public TLS endpoint stays up
// across a restart of the production HTTP and mTLS control process.
function gateway(tls, target) {
  let held = []
  let dropped = false
  let barrier = Promise.withResolvers()
  let writes = 0,
    reads = 0
  const server = createServer(tls, (req, res) => {
    if (req.method === "GET") reads++
    else writes++
    const upstream = request(
      { host, port: target, path: req.url, method: req.method, headers: req.headers, agent: false },
      (reply) => {
        if (!dropped && reply.statusCode === 202 && req.method === "POST" && req.url.endsWith("/runs")) {
          reply.resume()
          held.push(res)
          if (held.length === 2) {
            dropped = true
            for (const r of held) r.destroy()
            barrier.resolve()
          }
          return
        }
        res.writeHead(reply.statusCode, reply.headers)
        reply.pipe(res)
      },
    )
    upstream.on("error", () => {
      if (res.headersSent) return res.destroy()
      res.writeHead(503, { "content-type": "application/json" })
      res.end('{"error":{"code":"unknown_outcome","message":"Restarting"}}')
    })
    req.pipe(upstream)
  })
  return {
    server,
    committed: barrier.promise,
    tally: () => ({ reads, writes }),
    interruptNextPair() {
      assert.ok(dropped)
      held = []
      dropped = false
      barrier = Promise.withResolvers()
      return barrier.promise
    },
  }
}

// A failed drill must retain useful diagnostics without leaking credentials,
// workload arguments or resource identifiers. Missing confirmation alone
// cannot tell whether a worker sent a start request.
async function diagnose(t, pool, step, report) {
  try {
    const { rows } = await pool.query(
      `SELECT state,cleanup,job_id IS NOT NULL AS acknowledged,
       reason='unknown_duration' AS unmeasured, count(*)::int AS count
      FROM sc_runs GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`,
    )
    const { rows: holds } = await pool.query(
      "SELECT count(*)::int AS held FROM sc_projects WHERE reserved>0",
    )
    t.diagnostic(JSON.stringify({ step, rows, ...holds[0], unresolved: report?.unresolved }))
  } catch {
    t.diagnostic(JSON.stringify({ step, unavailable: true }))
  }
}

async function verify(pool, dir, prefix, journal, interrupted) {
  const entries = journal.filter((r) => r.event === "accepted")
  const results = new Map(journal.filter((r) => r.event === "result").map((r) => [r.sequence, r]))
  const { rows } = await pool.query(
    `SELECT r.run_id,r.project_id,r.state,r.cleanup,r.node_id,r.job_id,r.attempt_id,
     a.cleanup_receipt,a.closed_at,a.resolution,a.intent_at,a.completion,
     (SELECT count(*)::int FROM sc_attempts b WHERE b.run_id=r.run_id AND b.intent_at IS NOT NULL) AS starts,
     (SELECT count(*)::int FROM cp_receipts c WHERE c.resource_id=r.run_id AND c.action='run.submit') AS submissions
     FROM sc_runs r LEFT JOIN sc_attempts a USING(run_id,attempt_id)`,
  )
  assert.equal(entries.length + interrupted.size, rows.length)
  assert.equal(journal.filter((r) => r.event === "submit").length + interrupted.size, rows.length)
  assert.equal(results.size + interrupted.size, rows.length)
  const runs = new Map(entries.map((r) => [r.runHash, r]))
  const attempts = new Map()
  const containers = new Set()
  for (const row of rows) {
    const entry = runs.get(hash(row.run_id))
    const result = entry && results.get(entry.sequence)
    if (interrupted.has(row.run_id)) {
      assert.ok(!entry && row.cleanup && row.state === "timed_out" && row.job_id)
    } else {
      assert.ok(result?.cleanup && row.cleanup && result.state === row.state)
      assert.equal(row.project_id, entry.project === 0 ? "alpha" : "bravo")
    }
    assert.equal(row.submissions, 1)
    assert.equal(row.starts, row.intent_at ? 1 : 0)
    if (!row.job_id) {
      assert.equal(row.state, "canceled")
      assert.equal(result?.nodeHash, undefined)
      if (!row.intent_at) continue
      // Cancellation between authorizeStart and Start has a durable intent,
      // a local container and a cleanup receipt, but no started event.
    } else if (result) assert.equal(result.nodeHash, hash(row.node_id))
    assert.ok(row.cleanup_receipt && row.closed_at && row.intent_at && row.resolution === "node")
    attempts.set(row.attempt_id, row)
  }
  for (let i = 0; i < 3; i++) {
    const state = join(dir, `peer${i}`, "state")
    const files = await readdir(state)
    assert.ok(files.length)
    for (const name of files) {
      const { data } = JSON.parse(await readFile(join(state, name), "utf8"))
      const a = attempts.get(data.attemptId)
      assert.ok(a && a.node_id === `${prefix}worker${i}` && a.node_id === data.nodeId)
      assert.equal(a.run_id, data.runId)
      if (a.job_id) assert.equal(a.job_id, data.jobId)
      else {
        assert.equal(data.completion?.outcome, "canceled")
        assert.equal(data.completion?.durationMs, 0)
      }
      assert.equal(data.phase, "settled")
      assert.ok(data.completion?.cleanupReceipt === a.cleanup_receipt)
      assert.equal(data.completion.durationMs, a.completion.durationMs)
      assert.equal(data.completion.cleanupMs, a.completion.cleanupMs)
      assert.equal(data.completion.executionStartedAt, a.completion.executionStartedAt)
      if (!a.job_id) assert.equal(data.completion.executionStartedAt, undefined)
      assert.match(data.containerId, /^[a-f0-9]{64}$/)
      assert.ok(!containers.has(data.containerId))
      containers.add(data.containerId)
      attempts.delete(data.attemptId)
    }
    const { stdout } = await promisify(execFile)(
      "docker",
      ["ps", "-aq", "--filter", `label=dev.ramulus.node.owner=${prefix}worker${i}`],
      { timeout: 5000 },
    )
    assert.equal(stdout.trim(), "")
  }
  assert.equal(attempts.size, 0)
  assert.equal((await pool.query("SELECT FROM sc_projects WHERE reserved<>0")).rowCount, 0)
  return { runs: rows.length, containers: containers.size, uncleaned: 0 }
}

test("dedicated team load survives lost submissions, control process replacement and worker departure", {
  skip: process.env.SANDBOX_TEAM_LINUX !== "1",
  timeout: 190000,
}, async (t) => {
  const {
    SANDBOX_TEST_DATABASE_URL: external,
    SANDBOX_TEAM_PG_BIN: binDir,
    SANDBOX_TEAM_CONTROL_BIN: launcher,
    SANDBOX_TEAM_MEASUREMENTS: evidence,
    SANDBOX_TEST_ARCH: arch,
    SANDBOX_TEST_IMAGE: digest,
    SANDBOX_NODE_BIN: bin,
  } = process.env
  assert.ok(process.platform === "linux" && process.getuid() !== 0 && isAbsolute(bin))
  assert.ok(["arm64", "amd64"].includes(arch) && /^sha256:[a-f0-9]{64}$/.test(digest))
  if (launcher) assert.ok(isAbsolute(launcher))
  // The separate load process imports the built public SDK. Check its complete
  // dependency graph before preparing workers or touching the test database.
  await import("../sdk/typescript/dist/index.js").catch(() => {
    assert.fail("The load caller needs the built SDK and its dependencies. Run pnpm build first.")
  })
  if (evidence) {
    assert.ok(isAbsolute(evidence))
    await mkdir(evidence, { mode: 0o700 })
  }
  assert.ok(binDir ? isAbsolute(binDir) && !external : external && !new URL(external).search)
  let db = external,
    lab,
    primary,
    standby,
    promoteMs
  const dir = await mkdtemp(join(tmpdir(), "team-linux-"))
  const prefix = `lab_${randomUUID().replaceAll("-", "")}_`
  const base = { PATH: process.env.PATH, TMPDIR: dir }
  const processes = new Map()
  let server, fixture, caller, pool
  const controller = new AbortController()
  try {
    if (binDir) {
      const { clusters } = await import("../apps/control-plane/test/recovery-postgres.ts")
      const { migrate } = await import("../apps/control-plane/src/index.ts")
      const { installScheduler } = await import("../packages/control/src/index.ts")
      lab = await clusters(dir, binDir)
      primary = await lab.start("primary")
      standby = await lab.start("standby", primary)
      await lab.streaming(primary, standby)
      await migrate(primary.pool, installScheduler)
      db = lab.connection(primary)
    }
    fixture = await workloadFixture(dir, db, {
      arch,
      digest,
      prefix,
      ...(lab ? { disposable: { pool: primary.pool, close: async () => {} } } : {}),
    })
    const { tls, projects } = fixture
    pool = fixture.pool
    const { current_schema: schema } = (await pool.query("SELECT current_schema()")).rows[0]
    if (lab) assert.equal(schema, "public")
    else assert.match(schema, /^teamload_[a-f0-9]{32}$/)
    const root = join(dir, "peer0")
    for (let i = 0; i < 3; i++) {
      const p = join(dir, `peer${i}`)
      await chmod(join(p, "client.key"), 0o600)
      await mkdir(join(p, "state"), { mode: 0o700 })
    }
    await chmod(join(root, "server.key"), 0o600)
    const bundle = join(dir, "issuers.pem")
    await writeFile(bundle, Buffer.concat(tls.map((identity) => identity.server.ca)), { mode: 0o600 })
    const api = await port(),
      node = await port()
    assert.notEqual(api, node)
    const gatewayTLS = gateway(tls[0].server, api)
    server = gatewayTLS.server
    const baseUrl = `https://${host}:${await listen(server)}`
    async function stop(id, kill = false) {
      const shutdown = processes.get(id)
      processes.delete(id)
      await shutdown(kill)
    }
    async function start() {
      processes.set(
        "control",
        launch(
          launcher ?? process.execPath,
          launcher ? ["serve"] : [file("../apps/control-plane/src/main.ts"), "serve"],
          {
            ...base,
            SANDBOX_DATABASE_URL: db,
            PGOPTIONS: `-c search_path=${schema}`,
            SANDBOX_ORIGIN: baseUrl,
            SANDBOX_PORT: String(api),
            SANDBOX_NODE_BIND: host,
            SANDBOX_NODE_PORT: String(node),
            SANDBOX_NODE_CA_FILE: bundle,
            SANDBOX_NODE_CERT_FILE: join(root, "server.crt"),
            SANDBOX_NODE_KEY_FILE: join(root, "server.key"),
          },
        ),
      )
      await until(() =>
        fetch(`http://${host}:${api}/healthz`, { signal: AbortSignal.timeout(500) }).then(
          async (r) => {
            await r.body?.cancel()
            return true
          },
          () => false,
        ),
      )
    }
    async function worker(i) {
      const p = join(dir, `peer${i}`),
        id = `${prefix}worker${i}`
      processes.set(
        i,
        launch(
          bin,
          [
            "-node-id",
            id,
            "-scheduler",
            `https://${host}:${node}`,
            "-image",
            digest,
            "-ca",
            join(root, "ca.crt"),
            "-cert",
            join(p, "client.crt"),
            "-key",
            join(p, "client.key"),
            "-state-dir",
            join(p, "state"),
          ],
          base,
        ),
      )
      await until(
        async () =>
          (await pool.query("SELECT FROM sc_nodes WHERE node_id=$1 AND state='ready'", [id]))
            .rowCount === 1,
      )
    }
    await start()
    const target = join(dir, "target.json"),
      log = join(dir, "log.jsonl")
    await writeFile(target, JSON.stringify({ baseUrl, synthetic: true, projects }), { mode: 0o600 })
    caller = promisify(execFile)(
      process.execPath,
      [
        file("./soak-team.mjs"),
        "--target",
        target,
        "--out",
        log,
        "--seconds",
        "48",
        "--allow-synthetic",
      ],
      {
        signal: controller.signal,
        timeout: 115000,
        env: { ...base, NODE_EXTRA_CA_CERTS: join(root, "ca.crt") },
      },
    ).then(
      () => true,
      () => false,
    )
    const wait = AbortSignal.timeout(20000)
    await Promise.race([
      gatewayTLS.committed,
      once(wait, "abort", { signal: controller.signal }).then(() => {
        throw new Error("Missing admission")
      }),
      caller.then(() => {
        throw new Error("Premature caller exit")
      }),
    ])
    const before = performance.now()
    await stop("control", true)
    assert.equal((await pool.query("SELECT FROM sc_runs WHERE state='queued'")).rowCount, 2)
    if (lab) {
      // Compare admission identities and outstanding holds as a single set.
      // No independent job can enter this disposable cluster during handoff.
      const outstanding = async (source) =>
        (
          await source.query(
            "SELECT r.project_id,r.run_id,r.operation_id,p.reserved FROM sc_runs r JOIN sc_projects p USING(project_id) JOIN cp_receipts c ON c.resource_id=r.run_id AND c.operation_id=r.operation_id WHERE r.state='queued' AND p.reserved>0 ORDER BY r.project_id",
          )
        ).rows
      const expected = await outstanding(pool)
      assert.equal(expected.length, 2)
      assert.deepEqual(await outstanding(standby.pool), expected)
      await lab.failover(primary, standby)
      db = lab.connection(standby)
      pool = standby.pool
      assert.deepEqual(await outstanding(pool), expected)
      promoteMs = Math.round(performance.now() - before)
    }
    // Keep this interruption longer than the former 12-second cutoff.
    await sleep(Math.max(0, 13000 - (performance.now() - before)))
    await start()
    const restartMs = Math.round(performance.now() - before)
    await Promise.all([worker(0), worker(1)])
    let replacementError
    try {
      await until(
        async () =>
          (
            await pool.query(
              "SELECT FROM sc_runs WHERE project_id='alpha' AND state='timed_out' AND cleanup AND job_id IS NOT NULL",
            )
          ).rowCount === 1,
      )
      await stop(0)
      await worker(2)
    } catch (error) {
      replacementError = error
      await diagnose(t, pool, "replacement")
    }
    const success = await caller
    const records = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse)
    // Never copy the private checkpoint, environment or credentials to the
    // evidence directory. Keep failed samples with the same denominator.
    if (evidence)
      await writeFile(
        join(evidence, "team.jsonl"),
        records.map((r) => `${JSON.stringify(r)}\n`).join(""),
        { mode: 0o600, flag: "wx" },
      )
    const result = records.at(-1)
    t.diagnostic(
      JSON.stringify({ restartMs, finished: result.event === "end", projects: result.projects }),
    )
    if (!success || !result.complete) await diagnose(t, pool, "load")
    if (replacementError) throw replacementError
    assert.ok(
      success && result.clean && result.complete && result.rehearsal && !result.productionVerified,
    )
    assert.equal(result.reportedNodes, 3)
    assert.equal(records.filter((r) => r.event === "uncertain" && r.action === "run.submit").length, 2)
    assert.equal(JSON.parse(await readFile(`${log}.pending.json`, "utf8")).pending.length, 0)
    for (const i of [1, 2]) await stop(i)
    const receiptDirs = [0, 1, 2].map((i) => join(dir, `peer${i}`, "state"))
    const usage = await verifyTeamUsage(pool, projects, log, records, receiptDirs)
    for (const row of usage) assert.equal(row.observedStarts, row.dispatched)
    if (evidence)
      await writeFile(join(evidence, "usage.json"), `${JSON.stringify(usage)}\n`, {
        mode: 0o600,
        flag: "wx",
      })
    // A second caller loses both replies and exits before either result can
    // arrive. Start the same workers from their journals after its death.
    const interruptedLog = join(dir, "interrupted.jsonl")
    const checkpoint = `${interruptedLog}.pending.json`
    const pair = gatewayTLS.interruptNextPair()
    const env = { ...base, NODE_EXTRA_CA_CERTS: join(root, "ca.crt") }
    processes.set(
      "caller",
      launch(
        process.execPath,
        [
          file("./soak-team.mjs"),
          "--target",
          target,
          "--out",
          interruptedLog,
          "--seconds",
          "15",
          "--allow-synthetic",
        ],
        env,
      ),
    )
    await Promise.race([
      pair,
      once(AbortSignal.timeout(15000), "abort", { signal: controller.signal }).then(() => {
        throw new Error("Missing second pair")
      }),
    ])
    await stop("caller", true)
    const interrupted = new Set(
      (await pool.query("SELECT run_id FROM sc_runs WHERE state='queued'")).rows.map((r) => r.run_id),
    )
    assert.equal(interrupted.size, 2)
    const snapshot = await readFile(checkpoint, "utf8")
    assert.equal(JSON.parse(snapshot).pending.length, 2)
    const prior = gatewayTLS.tally()
    await Promise.all([worker(1), worker(2)])
    const report = await promisify(execFile)(
      process.execPath,
      [file("./recover-soak-team.mjs"), "--target", target, "--checkpoint", checkpoint],
      { env, timeout: 30000 },
    ).then(
      ({ stdout }) => JSON.parse(stdout),
      (e) => {
        try {
          return JSON.parse(e.stdout)
        } catch {
          return null
        }
      },
    )
    if (!report?.clean) await diagnose(t, pool, "caller", report)
    assert.ok(
      report?.clean && !report.complete && !report.productionVerified && report.checks.length === 2,
    )
    assert.ok(report.checks.every((c) => c.cleaned))
    assert.ok(snapshot === (await readFile(checkpoint, "utf8")))
    const recovered = gatewayTLS.tally()
    assert.equal(recovered.writes, prior.writes)
    assert.ok(recovered.reads > prior.reads)
    for (const i of [1, 2]) await stop(i)
    await stop("control")
    const facts = await verify(pool, dir, prefix, records, interrupted)
    if (evidence)
      await writeFile(
        join(evidence, "recovery.json"),
        `${JSON.stringify(
          {
            ...facts,
            control: launcher ? "package" : "source",
            arch,
            image: digest,
            reportedNodes: result.reportedNodes,
            synthetic: true,
            machines: 1,
            databasePromoted: !!lab,
            promoteMs,
            restartMs,
            restoredCaller: report,
            recoveryReads: recovered.reads - prior.reads,
            recoveryWrites: recovered.writes - prior.writes,
            productionVerified: false,
          },
          null,
          2,
        )}\n`,
        { mode: 0o600, flag: "wx" },
      )
    t.diagnostic(
      JSON.stringify({
        ...facts,
        reportedNodes: result.reportedNodes,
        machines: 1,
        recoveredAdmissions: 2,
        callerCrashRecovered: interrupted.size,
        recoveryReads: recovered.reads - prior.reads,
        recoveryWrites: recovered.writes - prior.writes,
        restartMs,
        workerReplaced: true,
        control: launcher ? "package" : "source",
        databasePromoted: !!lab,
        promoteMs,
        productionVerified: false,
      }),
    )
  } finally {
    controller.abort()
    await caller
    server?.closeAllConnections()
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    const stops = await Promise.allSettled([...processes.values()].map((stop) => stop()))
    // Both callers' probes survive here, including on failure. Use the promoted
    // pool when applicable, before closing the schema and removing the journals.
    if (caller) await reportProbes(t, pool, dir, prefix, evidence)
    await fixture?.close()
    await lab?.close()
    if (stops.every((r) => r.status === "fulfilled") && !lab?.hasChildren())
      await rm(dir, { recursive: true, force: true })
    else assert.fail("Check isolated processes and journals before removing the test directory")
  }
})
