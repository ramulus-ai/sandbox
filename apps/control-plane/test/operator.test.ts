// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process"
import { generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { installScheduler, type Offer, Scheduler, SchedulerTx } from "@sandbox/control"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { migrate, provision, transaction } from "../src/index.ts"
import { identities, withNode } from "./recovery-node.ts"
import { seed } from "./recovery-scenario.ts"

const url = process.env.SANDBOX_TEST_DATABASE_URL
const path = fileURLToPath(new URL("../src/operator.ts", import.meta.url))
const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const reviewKey = publicKey.export({ type: "spki", format: "der" }).toString("base64")
const reviewer = "external-reviewer"
const imageDigest = `sha256:${"1".repeat(64)}`
const evidenceDigest = `sha256:${"2".repeat(64)}`
const scope = (poolId: string, organizationId: string, ...ids: string[]) => ({
  poolId,
  projects: ids.map((projectId) => ({ organizationId, projectId })),
})
const both = scope("many", "team", "north", "south")
const north = scope("many", "team", "north")
const south = scope("many", "team", "south")
const single = scope("private", "lab", "rehearsal")
const shared = scope("hardware", "secure", "verified")
const schema = `operator_test_${randomUUID().replaceAll("-", "")}`
let root: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "operator-"))
})
afterAll(async () => {
  if (root) await rm(root, { recursive: true })
})

const trust = (allowed: typeof both, operator: string, database: string) => ({
  deploymentId: "test",
  schema,
  operator,
  database,
  allowed,
  reviewer,
  reviewKey,
})

async function cli(
  mode: string,
  input: object | string,
  options: { config?: string; signature?: Buffer; database?: string; extra?: string } = {},
) {
  const args = [path, mode]
  if (options.signature) {
    const signature = join(root, randomUUID())
    await writeFile(signature, options.signature, { mode: 0o600 })
    args.push(signature)
  }
  if (options.extra) args.push(options.extra)
  const child = spawn(process.execPath, args, {
    env: {
      PATH: process.env.PATH,
      TMPDIR: root,
      HOME: root,
      SANDBOX_OPERATOR_DATABASE_URL: options.database ?? url,
      SANDBOX_OPERATOR_TRUST_FILE: join(root, options.config ?? "many"),
    },
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 12000,
  })
  const exit = once(child, "close")
  let output = "",
    error = ""
  child.stdout.setEncoding("utf8").on("data", (data) => {
    output += data
  })
  child.stderr.setEncoding("utf8").on("data", (data) => {
    error += data
  })
  child.stdin.end(typeof input === "string" ? input : JSON.stringify(input))
  const [code] = await exit
  if (code !== 0) {
    expect(code).toBe(1)
    expect(output).toBe("")
    expect(error).toMatch(/^\{"error":"[a-z_]+"\}\n$/)
    throw new Error(JSON.parse(error).error)
  }
  expect(error).toBe("")
  return output
}

const request = (scope: typeof both, command: object, evidence: string = randomUUID()) => ({
  scope,
  command,
  evidence,
  evidenceDigest,
})
const prepare = (s: typeof both, c: object, evidence?: string) =>
  cli("plan", request(s, c, evidence), { config: s.poolId })
const apply = (body: string, config = "many") =>
  cli("apply", body, { config, signature: sign(null, Buffer.from(body), privateKey) })
async function change(s: typeof both, c: object) {
  const body = await prepare(s, c)
  const result = JSON.parse(await apply(body, s.poolId))
  expect(result).toMatchObject({
    operationId: JSON.parse(body).operationId,
    auditedProjects: s.projects.length,
    result: "completed",
  })
  return result
}

it("fails closed before connecting on duplicate JSON, untrusted signatures or extra arguments", async () => {
  const config = "offline"
  await writeFile(join(root, config), JSON.stringify(trust(north, "worker", "postgres")), {
    mode: 0o600,
  })
  const options = { config, database: "postgresql://worker@127.0.0.1:1/postgres" }
  await expect(cli("plan", '{"scope":{},"scope":{}}', options)).rejects.toThrow("ambiguous_json")
  await expect(cli("apply", {}, options)).rejects.toThrow("invalid_arguments")
  await expect(cli("status", {}, { ...options, extra: "--yes" })).rejects.toThrow("invalid_arguments")
  await expect(cli("apply", {}, { ...options, signature: Buffer.alloc(64) })).rejects.toThrow(
    "unverified_plan",
  )
}, 15000)

describe.skipIf(!url)("operator CLI on isolated PostgreSQL", () => {
  let pool: Pool
  let admin: Pool
  let scheduler: Scheduler
  let tls: Awaited<ReturnType<typeof identities>>
  let owner: { operator: string; database: string }
  beforeAll(async () => {
    if (
      !url ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
      new URL(url).search
    )
      throw new Error("Use an isolated loopback database without query parameters")
    admin = new Pool({ connectionString: url, max: 1 })
    owner = (await admin.query("SELECT session_user AS operator,current_database() AS database")).rows[0]
    await admin.query(`CREATE SCHEMA ${schema}`)
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 5 })
    scheduler = new Scheduler(pool)
    await migrate(pool, installScheduler)
    tls = await identities(root)
    for (const allowed of [both, single, shared]) {
      await writeFile(
        join(root, allowed.poolId),
        JSON.stringify(trust(allowed, owner.operator, owner.database)),
        { mode: 0o600 },
      )
    }
    await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      for (const s of [both, shared])
        for (const p of s.projects) {
          await provision(db, tx, {
            ...p,
            organizationName: "Operator fixture",
            projectName: p.projectId,
            ownerSubject: "admin",
            issuer: "https://issuer.example",
          })
          await tx.configureProject({
            ...p,
            poolId: s.poolId,
            trustDomain: s.poolId,
            arch: "arm64",
            imageDigest,
            isolation: s === shared ? "hardware" : "dedicated",
            maxConcurrent: 2,
            maxQueued: 5,
            softLimitMicros: 100000,
            hardLimitMicros: 200000,
            cpuSecondMicros: 1,
            gibSecondMicros: 1,
          })
        }
    })
  }, 20000)
  afterAll(async () => {
    await pool?.end()
    if (admin)
      try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      } finally {
        await admin.end()
      }
  })

  it("pins the operator, rejects partial pool scopes, unknown fields and unsigned changes", async () => {
    await writeFile(
      join(root, "wrong"),
      JSON.stringify(trust(north, `different-${owner.operator}`, owner.database)),
      { mode: 0o600 },
    )
    await expect(cli("status", { scope: north }, { config: "wrong" })).rejects.toThrow(
      "operator_mismatch",
    )
    await expect(prepare(north, { action: "freeze" })).rejects.toThrow("scope_mismatch")
    await expect(prepare(both, { action: "pause", gate: "admission" })).rejects.toThrow(
      "single_project_required",
    )
    await expect(
      prepare(scope("many", "other", "north"), { action: "pause", gate: "admission" }),
    ).rejects.toThrow("outside_allowlist")
    await expect(
      prepare(north, { action: "pause", gate: "admission", confirmed: true }),
    ).rejects.toThrow("invalid_input")
    await expect(prepare(north, { action: "pause", gate: "admission" }, "")).rejects.toThrow(
      "invalid_input",
    )
    const body = await prepare(north, { action: "pause", gate: "admission" })
    const forged = body.replace('"north"', '"south"')
    await expect(
      cli("apply", forged, { signature: sign(null, Buffer.from(body), privateKey) }),
    ).rejects.toThrow("unverified_plan")
    const moved = JSON.parse(body)
    moved.serverStartedAt = new Date(0).toISOString()
    await expect(apply(`${JSON.stringify(moved, null, 2)}\n`)).rejects.toThrow("stale_plan")
    const old = JSON.parse(body)
    old.issuedAt = new Date(0).toISOString()
    await expect(apply(`${JSON.stringify(old, null, 2)}\n`)).rejects.toThrow("expired_plan")
    expect(JSON.parse(await cli("status", { scope: north })).paused).toEqual([])
  }, 30000)

  it("serializes duplicate approvals, rejects stale plans, and audits every affected project", async () => {
    const stale = await prepare(north, { action: "pause", gate: "storage" })
    const body = await prepare(both, { action: "freeze" })
    const { operationId, evidence } = JSON.parse(body)
    const results = await Promise.allSettled([apply(body), apply(body)])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    const failure = results.find((r) => r.status === "rejected")
    expect(failure?.reason.message).toBe("evidence_already_used")
    await expect(prepare(both, { action: "freeze" })).rejects.toThrow("already_set")
    for (const s of [north, south]) {
      const row = JSON.parse(await cli("receipt", { scope: s, operationId }))
      expect(row).toMatchObject({
        operator: owner.operator,
        reviewer,
        action: "operator.freeze",
        result: "completed",
        evidence: { evidence, evidenceDigest },
      })
    }
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM cp_delivery JOIN cp_audit USING(seq) WHERE operation_id=$1",
      [operationId],
    )
    expect(rows[0].n).toBe(2)
    await change(both, { action: "thaw" })
    await expect(apply(stale)).rejects.toThrow("stale_plan")
    await expect(prepare(south, { action: "pause", gate: "storage" }, evidence)).rejects.toThrow(
      "evidence_already_used",
    )
  }, 30000)

  it("rolls back a scheduler mutation when its append-only audit cannot commit", async () => {
    const body = await prepare(north, { action: "pause", gate: "admission" })
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      await client.query("LOCK TABLE cp_audit IN SHARE MODE")
      await expect(apply(body)).rejects.toThrow("operator_unavailable")
    } finally {
      await client.query("ROLLBACK")
      client.release()
    }
    expect(JSON.parse(await cli("status", { scope: north })).paused).toEqual([])
    expect(
      (await pool.query("SELECT FROM sc_history WHERE evidence=$1", [JSON.parse(body).evidence]))
        .rowCount,
    ).toBe(0)
    await expect(
      cli("receipt", { scope: north, operationId: JSON.parse(body).operationId }),
    ).rejects.toThrow("receipt_unconfirmed")
  }, 20000)

  it("pauses one project, inspects pending delivery without taking a lease and resumes independently", async () => {
    await change(north, { action: "pause", gate: "admission" })
    const submit = (projectId: string) =>
      scheduler.transaction((tx) =>
        tx.submit({ projectId, credentialId: "service" }, randomUUID(), { command: ["true"] }),
      )
    await expect(submit("north")).rejects.toMatchObject({ code: "admission_paused" })
    expect((await submit("south")).state).toBe("queued")
    const pending = async () =>
      (
        await pool.query(
          "SELECT project_id,seq,delivery_id,retry_at,delivered_at FROM sc_events ORDER BY project_id,seq",
        )
      ).rows
    const before = await pending()
    const page = { scope: north, source: "scheduler", limit: 1 }
    const first = JSON.parse(await cli("outbox", page))
    expect(first.items[0]).toMatchObject({ seq: "1", state: "due" })
    const second = JSON.parse(await cli("outbox", { ...page, after: first.nextAfter }))
    expect(second.items[0].seq).toBe("2")
    const audit = JSON.parse(await cli("outbox", { scope: north, source: "audit" }))
    expect(audit.items.some((r: { action: string }) => r.action === "operator.pause")).toBe(true)
    expect(JSON.stringify([first, second, audit])).not.toMatch(
      /south|deliveryId|credential|command|signature|evidence/,
    )
    expect(await pending()).toEqual(before)
    await change(north, { action: "resume", gate: "admission" })
    expect((await submit("north")).state).toBe("queued")
  }, 30000)

  const ledger = {
    scope: north,
    from: "2024-01-01T00:00:00.000Z",
    split: "2024-07-01T00:00:00.000Z",
    to: "2025-01-01T00:00:00.000Z",
  }
  const reading = {
    entryId: "original",
    resourceId: "disk",
    meter: "replica_byte_ms",
    rule: "v1",
    evidence: "observation",
    startAt: ledger.from,
    endAt: ledger.to,
    units: 10,
    micros: 0,
    disposition: "confirmed",
  } as const

  it("exports one project's ledger with duplicate deliveries after canonical postings", async () => {
    const { from, split, to } = ledger
    const duplicateAt = "2025-01-02T00:00:00.000Z"
    const canonical = await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      await tx.recordUsage("north", reading)
      await tx.recordUsage("north", { ...reading, entryId: "redelivery" })
      // Give the duplicate its own timestamp before the subsequent canonical postings.
      await db.query("UPDATE sc_usage SET recorded_at=$1 WHERE project_id='north' AND entry_id=$2", [
        to,
        reading.entryId,
      ])
      await db.query(
        "UPDATE sc_usage_duplicates SET recorded_at=$1 WHERE project_id='north' AND source_id=$2",
        [duplicateAt, "redelivery"],
      )
      const reversal = await tx.reverseUsage("north", reading.entryId, "undo", "review")
      const corrected = await tx.recordUsage("north", {
        ...reading,
        entryId: "corrected",
        corrects: reading.entryId,
        units: 12,
      })
      const point = { ...reading, disposition: "rejected", units: 1, micros: 7 } as const
      const opening = await tx.recordUsage("north", {
        ...point,
        entryId: "at-from",
        startAt: from,
        endAt: from,
      })
      const rejected = await tx.recordUsage("north", {
        ...point,
        entryId: "at-split",
        startAt: split,
        endAt: split,
      })
      await tx.recordUsage("north", { ...point, entryId: "at-to", startAt: to, endAt: to })
      const foreign = { ...reading, evidence: "foreign" }
      await tx.recordUsage("south", foreign)
      await tx.recordUsage("south", { ...foreign, entryId: "foreign-copy" })

      // Historical completions have no outstanding reservations or queue activity.
      for (const [projectId, state, finishedAt] of [
        ["north", "succeeded", from],
        ["north", "failed", from],
        ["north", "succeeded", split],
        ["north", "succeeded", "2024-12-31T00:00:00.000Z"],
        ["north", "succeeded", to],
        ["south", "succeeded", split],
      ] as const) {
        await db.query(
          `INSERT INTO sc_runs(run_id,project_id,operation_id,credential_id,cpus,memory_mb,
           timeout_seconds,image,rates,reserve,state,cleanup,created_at,deadline,finished_at)
           VALUES($1,$2,$1,'service',1,256,60,$3,'{}',0,$4,true,
           $5::timestamptz-interval '1 second',$5::timestamptz+interval '1 minute',$5)`,
          [randomUUID(), projectId, imageDigest, state, finishedAt],
        )
      }
      return [{ ...reading, recordedAt: to }, reversal, corrected, opening, rejected]
    })
    const snapshot = () =>
      scheduler.snapshot(async (tx) => ({
        usage: await tx.usage("north"),
        entries: await tx.ledger("north", from, to),
      }))
    const before = await snapshot()
    const output = await cli("ledger", ledger)
    const report = JSON.parse(output)
    expect(output.trimEnd()).toBe(JSON.stringify(report))
    expect(output).not.toMatch(/"(?:hold|fingerprint|dimension|canonicalId|sourceId)":|foreign/)
    expect(report).toEqual({
      format: "sandbox.ledger.v1",
      deploymentId: "test",
      organizationId: "team",
      projectId: "north",
      poolId: "many",
      readAt: new Date(report.readAt).toISOString(),
      windows: [
        { from, to: split, successes: 1 },
        { from: split, to, successes: 2 },
      ],
      entries: expect.arrayContaining(canonical),
    })
    expect(report.entries).toHaveLength(canonical.length + 1)
    expect(report.entries.at(-1)).toEqual({
      ...reading,
      entryId: "redelivery",
      recordedAt: duplicateAt,
    })
    expect(await snapshot()).toEqual(before)
  }, 15000)

  it("exports 50,000 deliveries above 16 MiB and rejects oversize ledgers without partial output", async () => {
    const from = "2020-01-01T00:00:00.000Z"
    const split = "2020-01-02T00:00:00.000Z"
    const to = "2020-01-03T00:00:00.000Z"
    const window = { scope: north, from, split, to }
    const count = 50000
    try {
      // Exercise a full capture with stable ordering across identical timestamps.
      await pool.query(
        `INSERT INTO sc_usage
           (project_id,entry_id,resource_id,meter,rule,evidence,fingerprint,dimension,
            start_at,end_at,recorded_at,units,micros,disposition)
         SELECT 'north', 'bulk_' || lpad(n::text,5,'0'), 'disk_' || n, 'replica_byte_ms',
           'allocation-v1', repeat('e',128), 'fixture', 'bulk_' || n, $1,$2,$2,1,0,'confirmed'
           FROM generate_series(1,$3::int) AS n`,
        [from, to, count],
      )
      const output = await cli("ledger", window)
      expect(Buffer.byteLength(output)).toBeGreaterThan(16 * 1024 * 1024)
      const report = JSON.parse(output)
      expect(report.entries.length).toBe(count)
      expect(
        report.entries.every(
          (row: { entryId: string }, index: number) =>
            row.entryId === `bulk_${String(index + 1).padStart(5, "0")}`,
        ),
      ).toBe(true)
      await pool.query(
        `INSERT INTO sc_usage_duplicates(project_id,source_id,canonical_id)
         VALUES('north','bulk_extra','bulk_00001')`,
      )
      await expect(cli("ledger", window)).rejects.toThrow("ledger_export_too_large")
      await pool.query(
        "DELETE FROM sc_usage_duplicates WHERE project_id='north' AND source_id='bulk_extra'",
      )
      await pool.query(
        `UPDATE sc_usage SET resource_id=rpad(resource_id,128,'r'),rule=repeat('a',128),
           entry_id=rpad(entry_id,128,'b') WHERE project_id='north' AND start_at=$1`,
        [from],
      )
      await expect(cli("ledger", window)).rejects.toThrow("ledger_export_too_large")
    } finally {
      await pool.query(
        "DELETE FROM sc_usage_duplicates WHERE project_id='north' AND source_id='bulk_extra'",
      )
      await pool.query("DELETE FROM sc_usage WHERE project_id='north' AND start_at=$1", [from])
    }
  }, 60000)

  it("refuses a ledger correction whose original falls outside the export", async () => {
    const from = "2022-01-01T00:00:00.000Z"
    const split = "2022-01-02T00:00:00.000Z"
    const to = "2022-01-03T00:00:00.000Z"
    await scheduler.transaction(async (tx) => {
      await tx.recordUsage("north", {
        ...reading,
        entryId: "prior",
        startAt: "2021-12-31T00:00:00.000Z",
        endAt: from,
      })
      await tx.reverseUsage("north", "prior", "undo-prior", "review")
      await tx.recordUsage("north", {
        ...reading,
        entryId: "replacement",
        corrects: "prior",
        startAt: from,
        endAt: split,
      })
    })
    await expect(cli("ledger", { scope: north, from, split, to })).rejects.toThrow("incomplete_ledger")
  }, 15000)

  it("restricts ledger exports to one project under the configured operator", async () => {
    const config = "ledger-wrong"
    await writeFile(
      join(root, config),
      JSON.stringify(trust(north, `different-${owner.operator}`, owner.database)),
      { mode: 0o600 },
    )
    await expect(cli("ledger", ledger, { config })).rejects.toThrow("operator_mismatch")
    await expect(cli("ledger", { ...ledger, scope: both })).rejects.toThrow("single_project_required")
    await expect(cli("ledger", { ...ledger, scope: scope("many", "other", "north") })).rejects.toThrow(
      "outside_allowlist",
    )
    await expect(cli("ledger", ledger, { config: "hardware" })).rejects.toThrow("outside_allowlist")
  }, 15000)

  it("rejects supplied balances, noncanonical dates and invalid ledger windows", async () => {
    await expect(cli("ledger", { ...ledger, balances: {} })).rejects.toThrow("invalid_input")
    await expect(cli("ledger", { ...ledger, from: "2024-01-01T00:00:00Z" })).rejects.toThrow(
      /invalid_input|invalid_window/,
    )
    for (const invalid of [
      { split: ledger.from },
      { split: ledger.to },
      { split: "2023-12-31T00:00:00.000Z" },
      { to: "2025-01-01T00:00:01.000Z" },
    ]) {
      await expect(cli("ledger", { ...ledger, ...invalid })).rejects.toThrow("invalid_window")
    }
  }, 30000)

  it("binds the verified fence to the live attempt, reconciles unknown starts and requires a clean rejoin", async () => {
    const { running, waiting, fence } = await seed(pool, tls)
    const active = { nodeId: "worker", runId: running.submission.runId, attemptId: fence.attemptId }
    const resolve = {
      action: "resolve",
      ...active,
      completion: { outcome: "interrupted", durationMs: null, cleanupReceipt: randomUUID() },
    }
    const revoke = {
      action: "fence",
      ...active,
      volumeId: "active",
      generation: fence.generation,
      method: fence.method,
      receipt: fence.receipt,
    }
    await change(single, { action: "freeze" })
    const status = JSON.parse(
      await cli("status", { scope: single, runId: active.runId }, { config: "private" }),
    )
    expect(status.run).toMatchObject({ ...active, state: "recovery", hasIntent: true, fenced: false })
    expect(status.run).not.toHaveProperty("command")
    await expect(prepare(north, revoke)).rejects.toThrow("target_mismatch")
    await expect(prepare(single, resolve)).rejects.toThrow("invalid_recovery")
    await expect(prepare(single, { ...revoke, generation: "99" })).rejects.toThrow("fence_mismatch")
    await change(single, revoke)
    await expect(prepare(single, revoke)).rejects.toThrow("fence_mismatch")
    const prematureProof = {
      action: "resolve-duration",
      ...active,
      startedAt: running.submission.createdAt,
      durationMs: 1,
    }
    await expect(prepare(single, prematureProof)).rejects.toThrow("duration_already_known")
    // Retain a conflicting worker timestamp in the independently reviewed
    // recovery receipt even though it cannot be used for accounting.
    const observed = {
      ...resolve.completion,
      durationMs: 1,
      executionStartedAt: new Date(Date.parse(running.submission.createdAt) - 1).toISOString(),
    }
    await change(single, { ...resolve, completion: observed })
    const { rows } = await pool.query("SELECT completion FROM sc_attempts WHERE attempt_id=$1", [
      active.attemptId,
    ])
    expect(rows[0].completion).toEqual(observed)
    const run = await scheduler.snapshot((tx) => tx.getRun("rehearsal", active.runId))
    if (!run.startedAt || !run.finishedAt) throw Error("Missing timestamps")
    const timing = { ...prematureProof, startedAt: run.startedAt }
    const before = await scheduler.snapshot((tx) => tx.usage("rehearsal"))
    expect(before.unknown).toBe(1)
    await expect(prepare(single, { ...timing, nodeId: "another" })).rejects.toThrow("target_mismatch")
    await expect(prepare(single, { ...timing, startedAt: run.finishedAt })).rejects.toThrow(
      "duration_mismatch",
    )
    const fix = await prepare(single, timing)
    const plan = JSON.parse(fix)
    const { durationQuote } = plan
    expect(durationQuote).toMatchObject({ cpuMicros: 1, memoryMicros: 1, computeMicros: 2 })
    expect(durationQuote.releaseMicros).toBeGreaterThan(0)
    const tampered = `${JSON.stringify({ ...plan, durationQuote: { ...durationQuote, computeMicros: 0 } }, null, 2)}\n`
    await expect(apply(tampered, "private")).rejects.toThrow("stale_plan")
    expect(await scheduler.snapshot((tx) => tx.usage("rehearsal"))).toEqual(before)
    const fixed = JSON.parse(await apply(fix, "private"))
    expect(fixed.action).toBe("resolve-duration")
    await expect(apply(fix, "private")).rejects.toThrow("evidence_already_used")
    await expect(prepare(single, timing)).rejects.toThrow("duration_already_known")
    expect(
      JSON.parse(
        await cli("receipt", { scope: single, operationId: fixed.operationId }, { config: "private" }),
      ),
    ).toMatchObject({
      action: "operator.resolve-duration",
      resourceId: active.attemptId,
    })
    expect(await scheduler.snapshot((tx) => tx.usage("rehearsal"))).toMatchObject({
      unknown: 0,
      spentMicros: before.spentMicros + 2,
      reservedMicros: before.reservedMicros - durationQuote.releaseMicros,
    })
    const premature = await prepare(single, { action: "thaw" })
    await expect(apply(premature, "private")).rejects.toThrow("reconciliation_required")
    const proof = { result: "never_started", inventoryReceipt: randomUUID() }
    const restore = {
      action: "reconcile-restore",
      runId: waiting.submission.runId,
      volumeId: "waiting",
      proof,
    }
    await expect(prepare(single, restore)).rejects.toThrow("storage_proof_mismatch")
    await change(single, {
      ...restore,
      proof: { ...proof, storage: { receipt: randomUUID(), revokedThrough: "5" } },
    })
    const rejoin = { action: "rejoin", nodeId: "worker", bootId: "new_boot" }
    await expect(prepare(single, rejoin)).rejects.toThrow("rejoin_mismatch")
    await withNode(scheduler, tls, async (send) => {
      expect(
        await send({
          action: "heartbeat",
          inventory: {
            bootId: rejoin.bootId,
            attempts: [],
            images: [imageDigest],
            runtime: "dedicated",
            defaultDeny: true,
            hardQuota: true,
            storage: true,
          },
        }),
      ).toBe("quarantined")
      await change(single, rejoin)
      await change(single, { action: "thaw" })
      expect((await send<Offer>({ action: "claim" })).runId).toBe(waiting.submission.runId)
    })
    expect((await scheduler.snapshot((tx) => tx.getRun("rehearsal", active.runId))).state).toBe(
      "interrupted",
    )
  }, 65000)

  it("requires independently signed hardware review and exact destruction evidence before cleanup", async () => {
    const projectId = "verified"
    const approval = {
      imageDigest,
      validUntil: new Date(Date.now() + 3600000).toISOString(),
      failureDomains: ["a", "b"],
      isolationReview: "isolation",
      storageReview: "storage",
      networkReview: "network",
      previewReview: "preview",
      cacheReview: "cache",
      imageProvenance: "image",
      keyRevocation: "keys",
      capacityDrill: "capacity",
      failoverDrill: "failover",
      restoreDrill: "restore",
      settlementWindows: ["first", "second"],
      signedOffBy: reviewer,
      unresolvedBlockers: 0,
    }
    const review = { action: "review", approval }
    const submit = () =>
      scheduler.transaction((tx) =>
        tx.submit({ projectId, credentialId: "service" }, randomUUID(), { command: ["true"] }),
      )
    await expect(submit()).rejects.toMatchObject({ code: "shared_unverified" })
    await expect(
      prepare(shared, { action: "review", approval: { ...approval, unresolvedBlockers: 1 } }),
    ).rejects.toThrow("invalid_input")
    await expect(
      prepare(shared, { action: "review", approval: { ...approval, signedOffBy: "other" } }),
    ).rejects.toThrow("review_mismatch")
    await expect(
      prepare(shared, {
        action: "review",
        approval: { ...approval, imageDigest: `sha256:${"0".repeat(64)}` },
      }),
    ).rejects.toThrow("shared_unverified")
    await change(shared, review)
    const submitted = await submit()
    const nodeId = "vm"
    const hardware = await identities(await mkdtemp(join(root, "vm-")))
    await scheduler.transaction((tx) =>
      tx.provisionNode({
        poolId: "hardware",
        nodeId,
        fingerprint: hardware.fingerprint,
        arch: "arm64",
        location: "lab",
        failureDomain: "a",
        capacity: 1,
        cpus: 1,
        memoryMB: 512,
        images: [imageDigest],
        hardware: {
          validUntil: approval.validUntil,
          hardwareIsolation: "isolation",
          patchedHost: "patched",
          verifiedBoot: "boot",
          disposableKeys: "keys",
          vmDestruction: "destroy",
          hardQuota: "quota",
          denyByDefault: "deny",
        },
      }),
    )
    await withNode(scheduler, hardware, async (send) => {
      expect(
        await send({
          action: "heartbeat",
          inventory: {
            bootId: "boot",
            attempts: [],
            images: [imageDigest],
            runtime: "hardware",
            hardQuota: true,
            defaultDeny: true,
          },
        }),
      ).toBe("ready")
      const { attemptId } = await send<Offer>({ action: "claim" })
      await send({ action: "authorizeStart", attemptId })
      await send({ action: "started", attemptId, jobId: "guest" })
      const receipt = randomUUID()
      const completion = {
        outcome: "succeeded",
        durationMs: 1,
        cleanupReceipt: randomUUID(),
        destructionReceipt: receipt,
      }
      await send({ action: "finish", attemptId, completion }, "destruction_proof_required")
      const destroy = {
        action: "attest-destruction",
        attemptId,
        runId: submitted.runId,
        nodeId,
        receipt,
      }
      await expect(prepare(shared, { ...destroy, nodeId: "other" })).rejects.toThrow("target_mismatch")
      await change(shared, destroy)
      await expect(prepare(shared, destroy)).rejects.toThrow("destruction_proof_mismatch")
      await send(
        { action: "finish", attemptId, completion: { ...completion, destructionReceipt: "wrong" } },
        "destruction_proof_required",
      )
      expect(await send({ action: "finish", attemptId, completion })).toMatchObject({ accepted: true })
    })
    await change(shared, { action: "withdraw" })
    await expect(submit()).rejects.toMatchObject({ code: "shared_unverified" })
  }, 35000)
})
