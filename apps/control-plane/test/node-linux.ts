// SPDX-License-Identifier: AGPL-3.0-only

// Opt-in, one private schema and one Linux node. See deploy/node.md.
// Uses a synthetic OIDC issuer and, for storage or reentry, a synthetic test reviewer.
import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash, generateKeyPairSync, randomUUID, sign, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer, request, type Server } from "node:http"
import { request as secureRequest } from "node:https"
import { connect, type Socket, type Server as TcpServer, createServer as tcpServer } from "node:net"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual, promisify } from "node:util"
import { getRequestListener } from "@hono/node-server"
import {
  createNodeServer,
  installScheduler,
  leaseSeconds,
  type NodeView,
  type RunView,
  Scheduler,
  SchedulerTx,
  type UsageView,
} from "@sandbox/control"
import { Pool } from "pg"
import { createApp, migrate, provision, transaction } from "../src/index.ts"
import { provisionNode } from "../src/provision.ts"
import { fixtureProvider, issuer, login, origin } from "./identity.ts"

const loopback = "127.0.0.1"
const projectId = "node_test"
const suffix = randomUUID().replaceAll("-", "")
const nodeId = `node_${suffix}`
const schema = `sandbox_node_${suffix}`
const storage = process.env.SANDBOX_TEST_STORAGE === "1"
const reentry = process.env.SANDBOX_TEST_REENTRY === "1"
const partition = reentry || process.env.SANDBOX_TEST_PARTITION === "1"
const volumeId = "test-volume"
const execute = promisify(execFile)
const stop = new AbortController()
const signal = AbortSignal.any([
  stop.signal,
  AbortSignal.timeout(reentry ? 210000 : partition || storage ? 120000 : 90000),
])
const exit = () => stop.abort()
process.once("SIGINT", exit)
process.once("SIGTERM", exit)

class CheckFailed extends Error {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new CheckFailed(message)
}

async function credentials(dir: string) {
  // Keep private keys off the command line and outside the node journal.
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, {
      cwd: dir,
      timeout: 5000,
      stdio: "ignore",
      env: { PATH: process.env.PATH },
    })
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"]
  openssl(
    "req",
    "-new",
    "-x509",
    ...key,
    "-days",
    "1",
    "-subj",
    "/CN=node-test-ca",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  )
  for (const leaf of ["server", "client"]) {
    await writeFile(
      join(dir, "extensions"),
      leaf === "server"
        ? "extendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n"
        : "extendedKeyUsage=clientAuth\n",
    )
    openssl("req", "-new", ...key, "-subj", `/CN=${leaf}`, "-keyout", `${leaf}.key`, "-out", "leaf.csr")
    openssl(
      "x509",
      "-req",
      "-in",
      "leaf.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "1",
      "-extfile",
      "extensions",
      "-out",
      `${leaf}.pem`,
    )
    await chmod(join(dir, `${leaf}.key`), 0o600)
  }
  const client = new X509Certificate(await readFile(join(dir, "client.pem")))
  return {
    fingerprint: client.fingerprint256.replaceAll(":", "").toLowerCase(),
    tls: {
      ca: await readFile(join(dir, "ca.pem")),
      cert: await readFile(join(dir, "server.pem")),
      key: await readFile(join(dir, "server.key")),
    },
  }
}

async function listen(server: TcpServer) {
  server.listen(0, loopback)
  await once(server, "listening", { signal })
  const address = server.address()
  check(address && typeof address === "object", "Missing listener")
  return address.port
}

async function close(server: Server) {
  if (!server.listening) return
  const closing = once(server, "close")
  server.close()
  server.closeAllConnections()
  await closing
}

function store(dir: string, action: string, ...args: string[]) {
  const bin = process.env.SANDBOX_STORE_BIN
  check(storage && bin && isAbsolute(bin), "Storage test requires an absolute SANDBOX_STORE_BIN")
  return execute(
    bin,
    [
      action,
      "-node-id",
      nodeId,
      "-root",
      join(dir, "store"),
      "-project-id",
      projectId,
      "-location",
      "local",
      ...args,
    ],
    { timeout: 10000, maxBuffer: 65536, signal, env: { PATH: process.env.PATH, TMPDIR: dir } },
  ).catch(() => {
    // Do not include process arguments, journal contents or credential paths in CI.
    throw new CheckFailed(`sandbox-store ${action} failed`)
  })
}

function launch(bin: string, dir: string, port: number, image: string) {
  const child = spawn(
    bin,
    [
      "-node-id",
      nodeId,
      "-scheduler",
      `https://127.0.0.1:${port}`,
      "-image",
      image,
      "-ca",
      join(dir, "ca.pem"),
      "-cert",
      join(dir, "client.pem"),
      "-key",
      join(dir, "client.key"),
      "-state-dir",
      join(dir, "state"),
      ...(storage
        ? ["-store-root", join(dir, "store"), "-store-project", projectId, "-store-location", "local"]
        : []),
    ],
    { stdio: ["ignore", "ignore", "inherit"], env: { PATH: process.env.PATH, TMPDIR: dir } },
  )
  const done = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false))
    child.once("exit", (code) => resolve(code === 0))
  })
  void done.then(exit)
  return async () => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000)
    try {
      check(child.kill("SIGTERM") && (await done), "Node did not shut down cleanly")
    } finally {
      clearTimeout(timer)
    }
  }
}

// The public listener checks the configured Host, just as it does behind
// its TLS terminator. Never follow redirects or print a body or credential.
function client(port: number, headers: Record<string, string>) {
  return async function send<T>(
    path: string,
    status = 200,
    body?: unknown,
    revision?: string,
    key = randomUUID(),
  ) {
    signal.throwIfAborted()
    const post = body !== undefined
    const req = request({
      host: loopback,
      port,
      path: `/v2/projects/${projectId}${path}`,
      method: post ? "POST" : "GET",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: {
        host: new URL(origin).host,
        ...headers,
        ...(post && { "Content-Type": "application/json", "Idempotency-Key": key }),
        ...(revision && { "If-Match": `"${revision}"` }),
      },
    })
    const response = once(req, "response")
    req.end(post ? JSON.stringify(body) : undefined)
    const [res] = await response
    let data = ""
    for await (const chunk of res) {
      data += chunk
      check(data.length < 65536, "Oversized response")
    }
    check(res.statusCode === status, `Unexpected HTTP ${res.statusCode} for ${path.split("?")[0]}`)
    return JSON.parse(data) as T
  }
}

async function until<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  label: string,
  timeout = 20000,
) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    signal.throwIfAborted()
    const value = await read()
    if (ready(value)) return value
    await delay(250, undefined, { signal })
  }
  throw new CheckFailed(`Timed out waiting for ${label}`)
}

// Run the separate verifier and the real operator CLI only in this freshly
// created schema. Test identities never authorize any other scope. No review
// key, operator environment or database connection reaches the node.
async function testOperator(pool: Pool, dir: string) {
  const scope = { poolId: "dedicated", projects: [{ organizationId: "sandbox", projectId }] }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const trust = join(dir, "test-operator.json")
  const account = (await pool.query("SELECT session_user AS operator,current_database() AS database"))
    .rows[0]
  await writeFile(
    trust,
    JSON.stringify({
      ...account,
      schema,
      deploymentId: nodeId,
      allowed: scope,
      reviewer: "test-reviewer",
      reviewKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    }),
    { mode: 0o600, flag: "wx" },
  )
  const operator = async (mode: string, input: string, ...args: string[]) => {
    const proc = execute(
      process.execPath,
      [join(import.meta.dirname, "../src/operator.ts"), mode, ...args],
      {
        timeout: 8000,
        maxBuffer: 262144,
        signal,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          TMPDIR: dir,
          SANDBOX_OPERATOR_DATABASE_URL: process.env.SANDBOX_TEST_DATABASE_URL,
          SANDBOX_OPERATOR_TRUST_FILE: trust,
        },
      },
    )
    proc.child.stdin?.on("error", () => {}).end(input)
    return (await proc).stdout
  }
  // Only a random disposable schema gets this synthetic signing identity.
  return async (
    command: { action: string; [key: string]: unknown },
    evidenceBytes: string,
    denied?: string,
  ) => {
    const evidenceDigest = `sha256:${createHash("sha256").update(evidenceBytes).digest("hex")}`
    const input = { scope, evidence: randomUUID(), evidenceDigest, command }
    let raw: string
    try {
      raw = await operator("plan", JSON.stringify(input))
    } catch (error) {
      if (
        denied &&
        error instanceof Error &&
        "stderr" in error &&
        String(error.stderr).trim() === JSON.stringify({ error: denied })
      )
        return
      throw error
    }
    check(!denied, "Unsafe operator plan accepted")
    const plan = JSON.parse(raw)
    check(
      plan.schema === schema &&
        plan.deploymentId === nodeId &&
        plan.operator === account.operator &&
        plan.reviewer === "test-reviewer" &&
        plan.evidenceDigest === evidenceDigest &&
        plan.evidence === input.evidence &&
        isDeepStrictEqual(plan.scope, scope) &&
        isDeepStrictEqual(plan.command, command),
      "Incorrect test plan",
    )
    const sig = join(dir, randomUUID())
    await writeFile(sig, sign(null, Buffer.from(raw), privateKey), { mode: 0o600, flag: "wx" })
    const applied = JSON.parse(await operator("apply", raw, sig))
    const receipt = JSON.parse(
      await operator("receipt", JSON.stringify({ scope, operationId: plan.operationId })),
    )
    check(
      applied.operationId === plan.operationId &&
        applied.result === "completed" &&
        applied.auditedProjects === 1 &&
        receipt.operationId === plan.operationId &&
        receipt.action === `operator.${command.action}` &&
        receipt.operator === plan.operator &&
        receipt.reviewer === plan.reviewer &&
        receipt.result === "completed" &&
        receipt.evidence?.evidenceDigest === evidenceDigest &&
        receipt.evidence.planDigest === applied.planDigest,
      "Missing reviewed operator receipt",
    )
    return plan.operationId as string
  }
}

async function exerciseStorage(
  pool: Pool,
  dir: string,
  user: ReturnType<typeof client>,
  completed: RunView[],
  review: Awaited<ReturnType<typeof testOperator>>,
) {
  let previous = ""
  let priorGeneration = 0n
  for (const [outcome, script] of [
    ["succeeded", "test ! -e candidate && mkdir tree && echo first > tree/value"],
    ["succeeded", 'test "$(cat tree/value)" = first && echo second > tree/value'],
    ["canceled", 'test "$(cat tree/value)" = second && echo discard > tree/value && sleep 60'],
  ] as const) {
    const admission = await user<RunView>("/runs", 202, {
      command: ["/bin/sh", "-ec", script],
      volumeId,
      cpus: 1,
      memoryMB: 128,
      timeoutSeconds: 60,
    })
    const runId = admission.runId
    const path = `/runs/${runId}`
    const status = () => user<RunView>(path)
    const running = await until(status, (r) => r.state === "running" || r.cleanup, "persistent start")
    check(
      !running.cleanup && running.volumeId === volumeId && running.nodeId === nodeId,
      "Wrong storage placement",
    )
    if (outcome === "canceled") {
      const canceled = await user<RunView>(`${path}/cancel`, 202, {}, running.revision)
      check(
        canceled.state === "canceling" && !canceled.cleanup,
        "Persistent cancellation released the slot",
      )
    }
    // See the outstanding generation in the scheduler before supplying proof.
    const parked = await until(
      async () =>
        (
          await pool.query<{
            attempt_id: string
            generation: string
            head: string | null
            revision: string
          }>(
            `SELECT a.attempt_id, a.generation, v.head, v.revision
         FROM sc_attempts a JOIN sc_nodes n USING(node_id)
         JOIN sc_volumes v ON v.project_id=$2 AND v.volume_id=$3 AND a.generation=v.generation
         WHERE a.run_id=$1 AND a.node_id=$4 AND a.closed_at IS NULL AND a.fence_receipt IS NULL
         AND n.inventory->'storage'='true'::jsonb
         AND n.inventory->'attempts'=jsonb_build_array(jsonb_build_object(
             'attemptId',a.attempt_id,'volumeGeneration',a.generation::text))`,
            [runId, projectId, volumeId, nodeId],
          )
        ).rows[0],
      Boolean,
      "unfenced storage inventory",
    )
    check(
      parked?.head && BigInt(parked.generation) > priorGeneration && !(await status()).cleanup,
      "Missing generation or early cleanup",
    )
    const { attempt_id: attemptId, generation, head } = parked
    check((outcome === "succeeded") === (head !== previous), "Unexpected change to volume head")
    const { stdout } = await store(
      dir,
      "verify",
      "-state-dir",
      join(dir, "state"),
      "-attempt-id",
      attemptId,
      "-volume-id",
      volumeId,
      "-generation",
      generation,
      "-head",
      head,
    )
    const proof = JSON.parse(stdout)
    const fence = proof.manualFence
    const entry = join(dir, "state", `${createHash("sha256").update(attemptId).digest("hex")}.json`)
    const { data } = JSON.parse(await readFile(entry, "utf8"))
    check(
      data.attemptId === attemptId &&
        isDeepStrictEqual(proof.completion, data.completion) &&
        proof.confirmedHead === head &&
        proof.previousHead === previous &&
        proof.runId === runId &&
        proof.nodeId === nodeId &&
        proof.completion?.outcome === outcome &&
        (outcome === "succeeded"
          ? proof.publishedRevision === parked.revision && proof.candidateHead === head
          : !proof.candidateHead && !proof.publishedRevision) &&
        fence?.projectId === projectId &&
        fence.volumeId === volumeId &&
        fence.generation === generation &&
        fence.attemptId === attemptId &&
        fence.method === "storage_revoked" &&
        /^sha256:[a-f0-9]{64}$/.test(fence.receipt),
      "Independent cleanup proof did not match scheduler",
    )
    // Even successful local verification alone may never free a writer.
    const busy = await user<{ error: { code: string } }>("/runs", 409, {
      volumeId,
      command: ["/bin/true"],
    })
    check(busy.error.code === "volume_busy", "Competing writer was not fenced")
    const operationId = await review(
      {
        action: "fence",
        nodeId,
        runId,
        attemptId,
        volumeId,
        generation,
        receipt: fence.receipt,
        method: fence.method,
      },
      stdout,
    )
    const result = await until(status, (r) => r.cleanup || r.state === "recovery", "fenced finish")
    check(result.cleanup && result.state === outcome && result.jobId === proof.jobId, "Unsettled volume")
    const closed = await pool.query(
      `SELECT FROM sc_attempts a JOIN sc_volumes v ON v.project_id=$1 AND v.volume_id=$2
       WHERE a.attempt_id=$3 AND a.fence_receipt=$4 AND a.cleanup_receipt=$5
       AND v.generation>a.generation AND v.head=$6 AND a.closed_at IS NOT NULL`,
      [projectId, volumeId, attemptId, fence.receipt, proof.completion.cleanupReceipt, head],
    )
    check(closed.rowCount === 1, "Missing durable fence or cleanup")
    completed.push(result)
    if (reentry) return
    previous = head
    priorGeneration = BigInt(generation)
    console.log(
      "HTTP persistent, competing writer refused with 409",
      runId,
      outcome,
      "generation",
      generation,
      "head",
      head,
      "verified",
      fence.receipt,
      "test operator",
      operationId,
    )
  }
}

// The relay forwards ciphertext only. Closing both halves also severs any
// pooled TLS session. While cut, new connections never reach the scheduler.
function partitionLink(target: number) {
  let cut = false
  let forwarded = 0
  let refused = 0
  const sockets = new Set<Socket>()
  const server = tcpServer((client) => {
    client.on("error", () => client.destroy())
    if (cut) {
      refused++
      client.destroy()
      return
    }
    const upstream = connect(target, loopback)
    upstream.on("error", () => upstream.destroy())
    upstream.once("connect", () => forwarded++)
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.once("close", () => {
        sockets.delete(socket)
        client.destroy()
        upstream.destroy()
      })
    }
    client.pipe(upstream).pipe(client)
  })
  function disconnect() {
    cut = true
    for (const socket of sockets) socket.destroy()
  }
  return {
    server,
    disconnect,
    reconnect() {
      check(forwarded > 0 && refused > 0, "Missing live traffic or blocked reconnect")
      cut = false
    },
    async close() {
      disconnect()
      if (!server.listening) return
      const closed = once(server, "close")
      server.close()
      await closed
    },
  }
}

// Replay only test reports with the disposable leaf, after observing the real
// node's return. Never manufacture a heartbeat or send credentials in headers.
async function probeNode(dir: string, port: number) {
  const tls = {
    ca: await readFile(join(dir, "ca.pem")),
    cert: await readFile(join(dir, "client.pem")),
    key: await readFile(join(dir, "client.key")),
  }
  return async (message: object, status = 200) => {
    const req = secureRequest({
      ...tls,
      host: loopback,
      port,
      path: "/node/v1",
      method: "POST",
      agent: false,
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    })
    const response = once(req, "response")
    req.end(JSON.stringify(message))
    const [res] = await response
    let data = ""
    for await (const chunk of res) {
      data += chunk
      check(data.length < 65536, "Oversized node reply")
    }
    check(res.statusCode === status, "Unexpected response to node probe")
    return JSON.parse(data)
  }
}

async function exercisePartition(
  pool: Pool,
  dir: string,
  user: ReturnType<typeof client>,
  nodes: () => Promise<{ items: NodeView[] }>,
  link: ReturnType<typeof partitionLink>,
  port: number,
) {
  const key = randomUUID()
  const submit = () =>
    user<RunView>(
      "/runs",
      202,
      {
        command: storage
          ? ["/bin/sh", "-ec", "echo uncommitted > candidate && sleep 90"]
          : ["/bin/sleep", "90"],
        ...(storage && { volumeId }),
        cpus: 1,
        memoryMB: 128,
        timeoutSeconds: 120,
      },
      undefined,
      key,
    )
  const { runId, operationId } = await submit()
  const status = () => user<RunView>(`/runs/${runId}`)
  const running = await until(status, (r) => r.state === "running" || r.cleanup, "partition start")
  check(
    running.state === "running" && running.nodeId === nodeId && running.jobId,
    "Missing running guest",
  )
  const active = (
    await pool.query<{ attempt_id: string; generation: string | null; reserve: string }>(
      `SELECT a.attempt_id,a.generation,r.reserve FROM sc_attempts a JOIN sc_runs r USING(run_id,attempt_id)
      WHERE r.run_id=$1 AND a.intent_at IS NOT NULL AND a.lease_until>clock_timestamp()
        AND r.command IS NULL AND r.state='running'`,
      [runId],
    )
  ).rows[0]
  // 120 CPU seconds and 15 GiB seconds at one micro each.
  check(
    active && Number(active.reserve) === 135 && Boolean(active.generation) === storage,
    "Missing live grant",
  )
  const { attempt_id: attemptId, generation } = active
  const file = `${createHash("sha256").update(attemptId).digest("hex")}.json`
  const journal = async () => JSON.parse(await readFile(join(dir, "state", file), "utf8")).data
  const launched = await journal()
  check(
    launched.phase === "launched" &&
      launched.jobId === running.jobId &&
      /^[a-f0-9]{64}$/.test(launched.containerId),
    "Missing launched journal",
  )

  const cutAt = performance.now()
  link.disconnect()
  const replay = async () => {
    const copy = await submit()
    check(
      copy.runId === runId && copy.operationId === operationId,
      "Duplicate admission after partition",
    )
  }
  await replay()
  // The database clock and normal sweep determine expiry. No time travel,
  // manual quarantine or direct edits to leases or process state.
  await until(
    async () =>
      (
        await pool.query(
          `SELECT FROM sc_attempts a JOIN sc_runs r USING(run_id,attempt_id) JOIN sc_nodes n ON n.node_id=a.node_id
       WHERE a.attempt_id=$1 AND a.lease_until<=clock_timestamp() AND r.state='recovery'
         AND n.state='quarantined' AND n.inventory IS NULL`,
          [attemptId],
        )
      ).rowCount,
    (n) => n === 1,
    "lease expiry and quarantine",
    (leaseSeconds + 15) * 1000,
  )
  const remaining = leaseSeconds * 1000 + 250 - (performance.now() - cutAt)
  if (remaining > 0) await delay(remaining, undefined, { signal })
  const cleaned = await until(journal, (entry) => entry.phase === "cleaned", "local cleanup")
  check(
    cleaned.phase === "cleaned" &&
      cleaned.containerId === launched.containerId &&
      cleaned.completion?.outcome === "interrupted" &&
      cleaned.completion.cleanupReceipt,
    "Interrupted guest cleanup not recorded locally",
  )
  const held = async () => {
    const run = await status()
    check(
      run.state === "recovery" &&
        run.reason === "lease_lost" &&
        !run.cleanup &&
        run.jobId === running.jobId &&
        run.startedAt === running.startedAt &&
        run.nodeId === nodeId,
      "Expired intent changed or left recovery",
    )
    const node = (await nodes()).items[0]
    check(node?.state === "quarantined" && node.active === 1, "Quarantined slot released")
    const usage = await user<UsageView>("/usage")
    check(
      usage.spentMicros === 0 && usage.reservedMicros === Number(active.reserve) && usage.unknown === 0,
      "Incorrect hold on unresolved execution",
    )
  }
  await held()
  console.log("Partition exceeded lease, guest cleaned locally, recovery retained slot and budget")
  link.reconnect()
  // The sweep cleared inventory. Only the worker can repopulate it here.
  await until(
    async () =>
      (
        await pool.query(
          `SELECT FROM sc_nodes n JOIN sc_attempts a USING(node_id)
       WHERE n.node_id=$1 AND a.attempt_id=$2 AND n.state='quarantined' AND n.seen_at>a.lease_until
         AND n.inventory->'attempts'=jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
           'attemptId',a.attempt_id,'volumeGeneration',a.generation::text)))`,
          [nodeId, attemptId],
        )
      ).rowCount,
    (n) => n === 1,
    "returning worker inventory",
  )
  await replay()
  const probe = await probeNode(dir, port)
  check((await probe({ action: "claim" })).result === null, "Quarantined worker received a claim")
  const orders = (await probe({ action: "orders" })).result
  check(
    orders?.length === 1 && orders[0].attemptId === attemptId && orders[0].action === "stop",
    "Expired intent was offered again",
  )
  check(
    (await probe({ action: "authorizeStart", attemptId }, 409)).error?.code === "invalid_lease",
    "Expired grant was reissued",
  )
  for (const report of [
    { action: "started", jobId: running.jobId },
    { action: "renew" },
    { action: "finish", completion: cleaned.completion },
  ]) {
    const { result } = await probe({ ...report, attemptId })
    check(result?.accepted === false && result.reason === "stale_attempt", "Stale node report accepted")
  }
  if (storage) {
    const stale = await probe(
      {
        action: "publishVolume",
        attemptId,
        generation,
        expected: null,
        head: `sha256:${"a".repeat(64)}`,
      },
      409,
    )
    check(stale.error?.code === "fenced", "Expired writer could publish")
    const busy = await user<{ error: { code: string } }>("/runs", 409, {
      command: ["/bin/true"],
      volumeId,
    })
    check(busy.error.code === "volume_busy", "Competing writer admitted during recovery")
    check(
      (
        await pool.query(
          `SELECT FROM sc_volumes WHERE project_id=$1 AND volume_id=$2
      AND generation=$3 AND head IS NULL`,
          [projectId, volumeId, generation],
        )
      ).rowCount === 1,
      "Unconfirmed generation advanced",
    )
  }
  await held()
  const audited = await pool.query(
    `SELECT FROM sc_runs r JOIN sc_attempts a USING(run_id,attempt_id)
      JOIN cp_receipts c ON c.operation_id=r.operation_id AND c.resource_id=r.run_id
      JOIN sc_receipts s ON s.operation_id=r.operation_id AND s.run_id=r.run_id
      JOIN cp_audit u ON u.operation_id=r.operation_id AND u.resource_id=r.run_id
      JOIN cp_delivery d ON d.seq=u.seq
      WHERE r.run_id=$1 AND r.operation_id=$2 AND a.attempt_id=$3 AND r.command IS NULL
        AND u.action='run.submit' AND u.result='accepted' AND a.closed_at IS NULL
        AND a.cleanup_receipt IS NULL AND a.fence_receipt IS NULL AND a.resolution IS NULL
        AND (SELECT count(*) FROM sc_runs)=1 AND (SELECT count(*) FROM sc_attempts)=1
        AND (SELECT count(*) FROM cp_audit WHERE action='run.submit' AND result='accepted')=1
        AND NOT EXISTS (SELECT FROM sc_usage)
        AND (SELECT array_agg(action ORDER BY seq) FROM sc_history
             WHERE resource_id=r.run_id AND evidence=a.attempt_id AND node_id=a.node_id)
          =ARRAY['start_intent','lease_lost','stale_start','stale_renew','stale_finish']`,
    [runId, operationId, attemptId],
  )
  check(audited.rowCount === 1, "Duplicate or missing admission, history, audit or ledger mismatch")
  const final = await journal()
  check(
    (await readdir(join(dir, "state"))).length === 1 &&
      final.phase === "cleaned" &&
      final.runId === runId &&
      final.attemptId === attemptId &&
      final.containerId === launched.containerId &&
      final.completion?.cleanupReceipt === cleaned.completion.cleanupReceipt,
    "Journal changed on reconnect",
  )
  console.log(
    "Reconnected, one intent and Docker ID, stop only, stale reports audited, no charges",
    storage ? "and expired writer fenced" : "(ephemeral)",
  )
  if (reentry) {
    await recoverPartition(pool, dir, user, nodes, probe, running, attemptId, generation, journal)
    await replay()
  }
}

interface RetiredJob {
  runId: string
  jobId: string
  attemptId: string
  nodeId: string
  engineId: string
  containerId: string
  phase: string
  completion: import("@sandbox/control").Completion
}

// Docker's independent lifecycle log supplies a bounded observation even
// when the controller stopped receiving work before the final report.
async function removalEvidence(dir: string, job: RetiredJob, createdAt: string) {
  const docker = async (...args: string[]) =>
    (
      await execute("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
        timeout: 5000,
        signal,
        maxBuffer: 65536,
        env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, DOCKER_CONFIG: dir },
      })
    ).stdout.trim()
  check(
    /^[a-f0-9]{64}$/.test(job.containerId) &&
      (await docker("info", "--format", "{{.ID}}")) === job.engineId,
    "Different test engine",
  )
  const events = await docker(
    "events",
    "--since",
    String(Math.floor(Date.parse(createdAt) / 1000) - 1),
    "--until",
    String(Math.floor(Date.now() / 1000)),
    "--filter",
    "type=container",
    "--filter",
    `container=${job.containerId}`,
    "--filter",
    "event=start",
    "--filter",
    "event=die",
    "--filter",
    "event=destroy",
    "--format",
    "{{.Action}} {{.TimeNano}}",
  )
  const matches = /^start (\d+)\ndie (\d+)\ndestroy (\d+)$/.exec(events)
  check(
    matches?.[1] &&
      matches[2] &&
      matches[3] &&
      BigInt(matches[1]) < BigInt(matches[2]) &&
      BigInt(matches[2]) <= BigInt(matches[3]) &&
      !(await docker("ps", "-aq", "--filter", `id=${job.containerId}`)),
    "Expected one start, exit and verified removal on the original engine",
  )
  return { events, elapsedMs: Number((BigInt(matches[2]) - BigInt(matches[1])) / 1000000n) }
}

async function recoverPartition(
  pool: Pool,
  dir: string,
  user: ReturnType<typeof client>,
  nodes: () => Promise<{ items: NodeView[] }>,
  probe: Awaited<ReturnType<typeof probeNode>>,
  running: RunView,
  attemptId: string,
  generation: string | null,
  journal: () => Promise<RetiredJob>,
) {
  const { runId } = running
  const old = await journal()
  const target = { runId, attemptId, nodeId }
  check(
    old.phase === "cleaned" &&
      old.nodeId === nodeId &&
      old.jobId === running.jobId &&
      old.runId === runId &&
      old.attemptId === attemptId &&
      old.completion.outcome === "interrupted",
    "Original attempt identity lost",
  )
  const review = await testOperator(pool, dir)
  const inventory = async () =>
    (
      await pool.query<{ boot: string; empty: boolean }>(
        `SELECT n.inventory->>'bootId' AS boot, n.inventory->'attempts'='[]'::jsonb AS empty
     FROM sc_nodes n WHERE node_id=$1 AND state='quarantined' AND inventory IS NOT NULL`,
        [nodeId],
      )
    ).rows[0]
  const prior = await inventory()
  check(prior?.boot && !prior.empty, "Pending inventory disappeared")
  const rejoin = { action: "rejoin", nodeId, bootId: prior.boot }
  await review(rejoin, JSON.stringify(prior), "rejoin_mismatch")
  const removal = await removalEvidence(dir, old, running.createdAt)
  const completion = { ...old.completion }
  // Independently measured start-to-die time is only a lab observation.
  // Never infer a runtime from the lease, timeout or recovery interval.
  completion.durationMs ??= removal.elapsedMs
  check(
    Number.isSafeInteger(completion.durationMs) &&
      completion.durationMs > 0 &&
      completion.durationMs <= 120000,
    "Cannot settle without a measured duration",
  )
  const resolve = { action: "resolve", ...target, completion }
  let proofDigest = ""
  if (generation) {
    await review(resolve, JSON.stringify(old), "invalid_recovery")
    const { stdout } = await store(
      dir,
      "verify",
      "-state-dir",
      join(dir, "state"),
      "-attempt-id",
      attemptId,
      "-volume-id",
      volumeId,
      "-generation",
      generation,
      "-head",
      "empty",
    )
    const proof = JSON.parse(stdout)
    const fence = proof.manualFence
    check(
      proof.confirmedHead === "" &&
        proof.previousHead === "" &&
        !proof.candidateHead &&
        !proof.publishedRevision &&
        proof.nodeId === nodeId &&
        proof.jobId === old.jobId &&
        proof.runId === runId &&
        proof.engineId === old.engineId &&
        proof.containerId === old.containerId &&
        isDeepStrictEqual(proof.completion, old.completion) &&
        fence?.attemptId === attemptId &&
        fence.projectId === projectId &&
        fence.volumeId === volumeId &&
        fence.generation === generation &&
        fence.method === "storage_revoked" &&
        /^sha256:[a-f0-9]{64}$/.test(fence.receipt),
      "Missing independent retirement evidence",
    )
    proofDigest = fence.receipt
    await review(
      { action: "fence", ...target, volumeId, generation, receipt: fence.receipt, method: fence.method },
      stdout,
    )
    check(
      (
        await pool.query(
          `SELECT FROM sc_volumes WHERE project_id=$1 AND volume_id=$2 AND head IS NULL
      AND generation=$3::bigint+1`,
          [projectId, volumeId, generation],
        )
      ).rowCount === 1 && (await user<UsageView>("/usage")).reservedMicros === 135,
      "Fence changed hold or skipped generation",
    )
  }
  await review(resolve, JSON.stringify({ old, removal, proofDigest }))
  const closed = await user<RunView>(`/runs/${runId}`)
  const usage = await user<UsageView>("/usage")
  const cost = (ms: number) => Math.ceil(ms / 1000) + Math.ceil(ms / 8000)
  check(
    closed.cleanup &&
      closed.state === "interrupted" &&
      closed.jobId === old.jobId &&
      usage.unknown === 0 &&
      usage.reservedMicros === 0 &&
      usage.spentMicros === cost(completion.durationMs),
    "Operator settlement did not release exactly one hold",
  )
  const fresh = await until(inventory, (n) => n?.empty === true, "verified empty inventory", 35000)
  check(
    fresh?.boot === prior.boot &&
      (await journal()).phase === "unresolved" &&
      (await nodes()).items[0]?.active === 0 &&
      (await probe({ action: "claim" })).result === null,
    "Old worker lost its receipt or regained access before approval",
  )
  await review(rejoin, JSON.stringify({ fresh, runId, cleanupReceipt: completion.cleanupReceipt }))
  const ready = (await nodes()).items[0]
  check(
    ready?.state === "ready" && ready.active === 0 && ready.nodeId === nodeId,
    "Reviewed worker not ready",
  )
  console.log("Reviewed recovery, interrupted, reserve 135 -> 0, empty inventory and signed rejoin")
  let next: RunView | undefined
  if (generation) {
    const completed: RunView[] = []
    await exerciseStorage(pool, dir, user, completed, review)
    next = completed[0]
  } else {
    const queued = await user<RunView>("/runs", 202, {
      command: ["/bin/sleep", "1"],
      cpus: 1,
      memoryMB: 128,
      timeoutSeconds: 60,
    })
    next = await until(
      () => user<RunView>(`/runs/${queued.runId}`),
      (r) => r.cleanup,
      "post-rejoin dispatch",
      30000,
    )
  }
  check(
    next?.state === "succeeded" &&
      next.cleanup &&
      next.jobId &&
      next.jobId !== old.jobId &&
      next.runId !== runId &&
      next.nodeId === nodeId,
    "New intent did not settle on the reviewed worker",
  )
  const latest = await pool.query<{
    attempt_id: string
    generation: string | null
    head: string | null
    current: string | null
  }>(
    `SELECT a.attempt_id,a.generation,v.head,v.generation AS current FROM sc_attempts a
      JOIN sc_runs r USING(run_id,attempt_id) LEFT JOIN sc_volumes v USING(project_id,volume_id)
      WHERE a.run_id=$1 AND a.resolution='node' AND a.closed_at IS NOT NULL AND a.cleanup_receipt IS NOT NULL`,
    [next.runId],
  )
  const newAttempt = latest.rows[0]
  check(newAttempt && newAttempt.attempt_id !== attemptId, "Missing new attempt")
  const nextFile = join(
    dir,
    "state",
    `${createHash("sha256").update(newAttempt.attempt_id).digest("hex")}.json`,
  )
  const settled = await until(
    async () => JSON.parse(await readFile(nextFile, "utf8")).data as RetiredJob,
    (j) => j.phase === "settled",
    "new journal settlement",
  )
  check(
    settled.jobId === next.jobId &&
      settled.containerId !== old.containerId &&
      settled.completion.durationMs !== null &&
      (await readdir(join(dir, "state"))).length === 2,
    "Duplicate or incomplete journal",
  )
  if (generation) {
    check(
      newAttempt.generation &&
        newAttempt.current &&
        newAttempt.head &&
        BigInt(newAttempt.generation) === BigInt(generation) + 2n &&
        BigInt(newAttempt.current) === BigInt(generation) + 3n,
      "Generation handoff mismatch",
    )
    const stale = await probe(
      {
        action: "publishVolume",
        attemptId,
        generation,
        expected: newAttempt.head,
        head: `sha256:${"b".repeat(64)}`,
      },
      409,
    )
    check(
      stale.error?.code === "fenced" &&
        (
          await pool.query(
            "SELECT FROM sc_volumes WHERE project_id=$1 AND volume_id=$2 AND generation=$3 AND head=$4",
            [projectId, volumeId, newAttempt.current, newAttempt.head],
          )
        ).rowCount === 1,
      "Retired writer changed the replacement head",
    )
    console.log(
      "Old publication refused, generations",
      generation,
      newAttempt.generation,
      newAttempt.current,
    )
  }
  const total = cost(completion.durationMs) + cost(settled.completion.durationMs)
  const final = await user<UsageView>("/usage")
  const node = (await nodes()).items[0]
  const verified = await pool.query(
    `SELECT FROM sc_attempts a WHERE a.attempt_id=$1 AND a.resolution='operator'
      AND a.closed_at IS NOT NULL AND a.cleanup_receipt=$2
      AND (SELECT count(*) FROM sc_attempts)=2 AND (SELECT count(*) FROM sc_runs)=2
      AND (SELECT count(*) FROM sc_history WHERE action='start_intent')=2
      AND (SELECT count(*) FROM cp_audit u JOIN cp_delivery d USING(seq) WHERE u.action LIKE 'operator.%')=$3
      AND (SELECT count(*) FROM sc_usage WHERE disposition='confirmed' AND meter='cleanup_ms')=2
      AND (SELECT count(*) FROM sc_usage WHERE disposition='confirmed' AND meter='run_ms')=2
      AND (SELECT sum(micros) FROM sc_usage)=$4`,
    [attemptId, completion.cleanupReceipt, generation ? 4 : 2, total],
  )
  check(
    verified.rowCount === 1 &&
      node?.state === "ready" &&
      node.active === 0 &&
      final.reservedMicros === 0 &&
      final.unknown === 0 &&
      final.spentMicros === total,
    "Reentry audit, slot or ledger mismatch",
  )
  console.log(
    "Two settled intents, one reviewed node, active 0, reserved 0, unknown 0, spent micros",
    total,
  )
}

async function exercise(
  dir: string,
  pool: Pool,
  port: number,
  owner: Record<string, string>,
  operator: Record<string, string>,
  link: ReturnType<typeof partitionLink> | undefined,
  nodePort: number,
) {
  const nodes = () => client(port, operator)<{ items: NodeView[] }>("/nodes")
  await until(
    nodes,
    ({ items }) => items.some((n) => n.nodeId === nodeId && n.state === "ready"),
    "node registration",
  )
  const { token } = await client(port, owner)<{ token: string }>("/service-accounts", 201, {
    name: "node-test",
    permissions: ["runs:read", "runs:submit", "runs:cancel", "usage:read"],
    ttlSeconds: reentry ? 240 : 180,
    ...(storage && { volumeIds: [volumeId] }),
  })
  check(token, "Missing service credential")
  const user = client(port, { authorization: `Bearer ${token}` })
  await user("/nodes", 403)
  if (link) return exercisePartition(pool, dir, user, nodes, link, nodePort)
  const from = new Date(Date.now() - 60000).toISOString()
  const completed: RunView[] = []
  if (storage) await exerciseStorage(pool, dir, user, completed, await testOperator(pool, dir))
  for (const [expected, command] of [
    [
      "succeeded",
      [
        "/bin/sh",
        "-ec",
        'test "$(id -u)" = 65534 && test "$PWD" = /workspace && test ! -e /sys/class/net/eth0 && test ! -w / && echo ok > evidence && test -s evidence',
      ],
    ],
    ["failed", ["/bin/sh", "-c", "exit 7"]],
    ["timed_out", ["/bin/sleep", "60"]],
    ["canceled", ["/bin/sleep", "60"]],
  ] as const) {
    const key = randomUUID()
    const submit = () =>
      user<RunView>(
        "/runs",
        202,
        { command, cpus: 1, memoryMB: 128, timeoutSeconds: expected === "timed_out" ? 5 : 60 },
        undefined,
        key,
      )
    const admission = await submit()
    const replay = await submit()
    check(
      admission.state === "queued" &&
        replay.runId === admission.runId &&
        replay.operationId === admission.operationId,
      "Admission replay mismatch",
    )
    const path = `/runs/${admission.runId}`
    const status = () => user<RunView>(path)
    if (expected === "canceled") {
      const running = await until(status, (r) => r.state === "running" || r.cleanup, "running guest")
      check(
        running.state === "running" && running.jobId && running.nodeId === nodeId,
        "Cancellation target never ran",
      )
      // Independently observe the real lease being extended before cancel.
      await until(
        async () =>
          (
            await pool.query(
              `SELECT FROM sc_attempts WHERE run_id=$1 AND closed_at IS NULL
           AND lease_until > intent_at + $2::int * interval '1 second'`,
              [admission.runId, leaseSeconds],
            )
          ).rowCount,
        (n) => n === 1,
        "committed renewal",
      )
      const active = (await nodes()).items[0]
      check(active?.active === 1 && active.nodeId === nodeId, "Missing active slot")
      const drained = await client(port, operator)<NodeView>(
        `/nodes/${nodeId}/drain`,
        200,
        {},
        active.revision,
      )
      check(drained.state === "draining" && drained.active === 1, "Drain released an occupied slot")
      const cancel = await user<RunView>(`${path}/cancel`, 202, {}, running.revision)
      check(cancel.state === "canceling" && !cancel.cleanup, "Cancellation skipped cleanup")
      console.log("Observed running, renewed and HTTP 202 canceling", running.runId)
    }
    const result = await until(status, (r) => r.cleanup || r.state === "recovery", expected)
    check(
      result.state === expected &&
        result.jobId &&
        result.nodeId === nodeId &&
        result.cleanup &&
        result.startedAt &&
        result.finishedAt &&
        result.runId === admission.runId,
      `Unexpected outcome ${result.state}`,
    )
    completed.push(result)
    console.log(
      "HTTP 202 admission and replay, HTTP 200 status",
      result.runId,
      result.jobId,
      result.state,
      "cleanup",
      result.cleanup,
    )
  }
  const { items } = await nodes()
  check(
    items.length === 1 && items[0]?.active === 0 && items[0].state === "draining",
    "Node still occupied",
  )
  const waiting = await user<RunView>("/runs", 202, { command: ["/bin/true"] })
  await delay(2250, undefined, { signal })
  const queued = await user<RunView>(`/runs/${waiting.runId}`)
  check(
    queued.state === "queued" &&
      queued.reason === "no_available_nodes" &&
      !queued.nodeId &&
      !queued.jobId,
    "Drained node claimed work",
  )
  const removed = await user<RunView>(`/runs/${waiting.runId}/cancel`, 202, {}, queued.revision)
  check(removed.state === "canceled" && removed.cleanup && !removed.jobId, "Queue cancellation failed")
  console.log("HTTP drain, queued with no assignment, canceled before dispatch", waiting.runId)
  const range = new URLSearchParams({ from, to: new Date(Date.now() + 60000).toISOString() })
  const ledger = await user<{
    items: { runId: string; meter: string; disposition: string; units: number | null }[]
  }>(`/ledger?${range}`)
  for (const result of completed) {
    const entries = ledger.items.filter((e) => e.runId === result.runId)
    check(
      entries.some((e) => e.meter === "cleanup_ms" && e.disposition === "confirmed"),
      "Missing cleanup accounting",
    )
    check(
      entries.some(
        (e) => e.meter === "run_ms" && e.disposition === "confirmed" && e.units !== null && e.units > 0,
      ),
      "Unexpected runtime accounting",
    )
  }
  const usage = await user<UsageView>("/usage")
  check(
    usage.unknown === 0 && usage.reservedMicros === 0 && usage.spentMicros > 0,
    "Unresolved usage or budget hold",
  )
  console.log(
    "HTTP ledger confirmed",
    completed.length,
    "jobs and cleanup receipts, zero outstanding reservations",
  )
}

async function receipts(dir: string, pool: Pool) {
  const { rows } = await pool.query<{
    run_id: string
    attempt_id: string
    job_id: string
    cleanup_receipt: string
  }>(
    `SELECT r.run_id, a.attempt_id, r.job_id, a.cleanup_receipt
       FROM sc_attempts a JOIN sc_runs r USING (run_id,attempt_id)
       WHERE a.resolution='node' AND a.closed_at IS NOT NULL AND a.intent_at IS NOT NULL
         AND r.command IS NULL AND r.cleanup AND a.node_id=$1`,
    [nodeId],
  )
  const files = await readdir(dir)
  check(
    rows.length === (storage ? 7 : 4) && files.length === rows.length,
    "Unexpected number of attempts or journal entries",
  )
  for (const file of files) {
    check(/^[0-9a-f]{64}\.json$/.test(file), "Unexpected journal file")
    const { data } = JSON.parse(await readFile(join(dir, file), "utf8"))
    const i = rows.findIndex(
      (r) =>
        r.run_id === data.runId &&
        r.job_id === data.jobId &&
        r.attempt_id === data.attemptId &&
        r.cleanup_receipt &&
        r.cleanup_receipt === data.completion?.cleanupReceipt,
    )
    check(
      i !== -1 &&
        data.phase === "settled" &&
        data.nodeId === nodeId &&
        /^[0-9a-f]{64}$/.test(data.containerId),
      "Unmatched journal entry",
    )
    rows.splice(i, 1)
  }
  console.log(files.length, "settled Docker IDs and cleanup receipts matched PostgreSQL")
}

async function run(pool: Pool, dir: string, bin: string, imageDigest: string, arch: string) {
  const { tls, fingerprint } = await credentials(dir)
  const state = join(dir, "state")
  await mkdir(state, { mode: 0o700 })
  if (storage) {
    await mkdir(join(dir, "store"), { mode: 0o700 })
    await store(dir, "init")
  }
  await migrate(pool, installScheduler)
  const poolId = "dedicated"
  await transaction(pool, async (db) => {
    const tx = new SchedulerTx(db)
    await provision(db, tx, {
      organizationId: "sandbox",
      organizationName: "Sandbox",
      issuer,
      ownerSubject: "owner",
      projectId,
      projectName: "Test",
      operatorSubject: "operator",
      policy: {
        poolId,
        trustDomain: "test",
        arch,
        imageDigest,
        maxConcurrent: 1,
        maxQueued: 5,
        softLimitMicros: 10000,
        hardLimitMicros: 20000,
        cpuSecondMicros: 1,
        gibSecondMicros: 1,
      },
    })
    if (storage) await tx.registerVolume({ projectId, volumeId, location: "local" })
    await provisionNode(db, tx, {
      projectId,
      node: {
        nodeId,
        poolId,
        arch,
        fingerprint,
        location: "local",
        failureDomain: "test",
        capacity: 1,
        cpus: 1,
        memoryMB: 512,
        images: [imageDigest],
      },
    })
  })
  const provider = fixtureProvider()
  const app = await createApp({
    pool,
    origin,
    identity: provider.identity,
    queue: (db) => new SchedulerTx(db),
  })
  const owner = await login(app, provider)
  const operator = await login(app, provider, { sub: "operator" })
  const api = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }))
  const scheduler = createNodeServer(new Scheduler(pool), tls)
  let authorized = false
  scheduler.on("secureConnection", (socket) => {
    authorized ||=
      socket.authorized &&
      socket.getProtocol() === "TLSv1.3" &&
      socket.getPeerX509Certificate()?.fingerprint256.replaceAll(":", "").toLowerCase() === fingerprint
  })
  let link: ReturnType<typeof partitionLink> | undefined
  try {
    const port = await listen(api)
    const target = await listen(scheduler)
    link = partition ? partitionLink(target) : undefined
    const nodePort = link ? await listen(link.server) : target
    const terminate = launch(bin, dir, nodePort, imageDigest)
    // Match the production process's expiry sweep. A stale finish must
    // surface as recovery, even during this single-node rehearsal.
    const sweep = setInterval(() => {
      void transaction(pool, (db) => new SchedulerTx(db).sweep(100)).catch(exit)
    }, 5000)
    try {
      await exercise(dir, pool, port, owner, operator, link, nodePort)
      check(authorized, "No authenticated TLS 1.3 node")
    } finally {
      clearInterval(sweep)
      await terminate()
    }
    if (!link) await receipts(state, pool)
  } finally {
    await Promise.all([link?.close(), close(api), close(scheduler)])
  }
}

async function main() {
  const {
    SANDBOX_TEST_DATABASE_URL: connectionString,
    SANDBOX_NODE_BIN: bin,
    SANDBOX_TEST_IMAGE: image,
    SANDBOX_TEST_ARCH: arch,
  } = process.env
  check(
    process.env.SANDBOX_TEST_NODE === "1" && bin && isAbsolute(bin),
    "Set SANDBOX_TEST_NODE=1 and absolute SANDBOX_NODE_BIN",
  )
  check(
    image && /^sha256:[a-f0-9]{64}$/.test(image) && (arch === "arm64" || arch === "amd64"),
    "Set SANDBOX_TEST_IMAGE and SANDBOX_TEST_ARCH",
  )
  check(connectionString, "Set SANDBOX_TEST_DATABASE_URL")
  const url = new URL(connectionString)
  check(
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.hostname === loopback &&
      !url.search &&
      !url.hash &&
      url.username &&
      url.pathname.length > 1,
    "Only isolated loopback PostgreSQL is supported",
  )
  const config = {
    connectionString,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
    query_timeout: 6500,
  }
  const admin = new Pool({ ...config, max: 1 })
  const dir = await realpath(await mkdtemp(join(tmpdir(), "node-linux-")))
  try {
    await admin.query(`CREATE SCHEMA ${schema}`)
    console.log("Created private schema", schema, "for", nodeId, arch)
    try {
      const pool = new Pool({ ...config, max: 5, options: `-c search_path=${schema}` })
      try {
        check(
          (await pool.query("SELECT current_schema()")).rows[0].current_schema === schema,
          "Wrong schema",
        )
        await run(pool, dir, bin, image, arch)
      } finally {
        await pool.end()
      }
    } finally {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`)
      console.log("Dropped private schema", schema)
    }
  } finally {
    await admin.end()
    await rm(dir, { recursive: true, force: true })
  }
  console.log("PASS sandbox-node, TLS 1.3, PostgreSQL, Hono HTTP and Docker")
}

main().catch((error) => {
  console.error(
    "FAIL",
    error instanceof CheckFailed ? error.message : "Check test configuration, listener or process",
  )
  process.exitCode = 1
})
