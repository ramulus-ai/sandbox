// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto"
import { mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { installScheduler, SchedulerTx } from "@sandbox/control"
import { Pool } from "pg"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { migrate, provision, transaction } from "../src/index.ts"
import { encodeBatch, publishLedger } from "../src/ledger-stream.ts"

let root: string
let output: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ledger-"))
  output = join(root, "ledger.ndjson")
})
afterEach(async () => {
  await rm(root, { recursive: true })
})

it("counts UTF-8 bytes including every LF at both limits", () => {
  const text = `${"é".repeat(2043)}x`
  const limit = 2 ** 31
  const row = { x: text }
  expect(encodeBatch([row], limit - 4096)).toEqual({ chunk: `${JSON.stringify(row)}\n`, bytes: limit })
  expect(() => encodeBatch([{ x: `${text}x` }], 0)).toThrow("ledger_export_too_large")
  expect(() => encodeBatch([row], limit - 4095)).toThrow("ledger_export_too_large")
})

it("leaves a racing destination intact and removes the private file", async () => {
  await expect(
    publishLedger(output, async (write) => {
      await write([{ partial: true }])
      await writeFile(output, "other", { flag: "wx" })
      return { sources: 0, duplicates: 0 }
    }),
  ).rejects.toMatchObject({ code: "EEXIST" })
  expect(await readFile(output, "utf8")).toBe("other")
  expect(await readdir(root)).toEqual(["ledger.ndjson"])
})

const url = process.env.SANDBOX_TEST_DATABASE_URL
const operator = fileURLToPath(new URL("../src/operator.ts", import.meta.url))
const schema = `stream_${randomUUID().replaceAll("-", "")}`
const organizationId = "team"
const projectId = "alpha"
const poolId = "dedicated"
const projects = [projectId, "bravo"].map((projectId) => ({ organizationId, projectId }))
const scope = { poolId, projects: [{ organizationId, projectId }] }
const from = "2024-01-01T00:00:00.000Z"
const split = "2024-07-01T00:00:00.000Z"
const to = "2025-01-01T00:00:00.000Z"
const request = { scope, from, split, to }
const reading = {
  entryId: "source",
  resourceId: "disk",
  meter: "replica_byte_ms",
  rule: "r1",
  evidence: "proof",
  startAt: from,
  endAt: to,
  units: 7,
  micros: 0,
  disposition: "confirmed",
} as const

function cli(input: object = request, paths = [output]) {
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [operator, "ledger-stream", ...paths],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        SANDBOX_OPERATOR_DATABASE_URL: url,
        SANDBOX_OPERATOR_TRUST_FILE: join(root, "trust"),
      },
      encoding: "utf8",
      input: JSON.stringify(input),
      maxBuffer: 1024,
      timeout: 30000,
    },
  )
  if (error) throw error
  if (status !== 0) {
    expect(status).toBe(1)
    expect(stdout).toBe("")
    expect(stderr).toMatch(/^\{"error":"[a-z_]+"\}\n$/)
    throw new Error(JSON.parse(stderr).error)
  }
  expect(stderr).toBe("")
  return JSON.parse(stdout)
}

function header(readAt: string, first = 0, second = 0) {
  return {
    format: "sandbox.ledger.v2",
    deploymentId: "test",
    organizationId,
    projectId,
    poolId,
    readAt: new Date(readAt).toISOString(),
    windows: [
      { from, to: split, successes: first },
      { from: split, to, successes: second },
    ],
  }
}

describe.skipIf(!url)("ledger-stream on isolated PostgreSQL", () => {
  let admin: Pool
  let pool: Pool
  let trust: string

  beforeAll(async () => {
    if (
      !url ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
      new URL(url).search
    )
      throw new Error("Use a disposable loopback database without query parameters")
    admin = new Pool({ connectionString: url, max: 1 })
    await admin.query(`CREATE SCHEMA ${schema}`)
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 2 })
    await migrate(pool, installScheduler)
    const { rows } = await admin.query("SELECT session_user AS operator,current_database() AS database")
    trust = JSON.stringify({
      ...rows[0],
      schema,
      deploymentId: "test",
      allowed: { poolId, projects },
      reviewer: "reviewer",
      reviewKey: generateKeyPairSync("ed25519")
        .publicKey.export({ type: "spki", format: "der" })
        .toString("base64"),
    })
    await transaction(pool, async (db) => {
      for (const project of projects) {
        await provision(db, new SchedulerTx(db), {
          ...project,
          organizationName: "Team",
          projectName: project.projectId,
          ownerSubject: "admin",
          issuer: "https://issuer.example",
          policy: {
            poolId,
            trustDomain: "team",
            arch: "arm64",
            imageDigest: `sha256:${"1".repeat(64)}`,
            maxConcurrent: 1,
            maxQueued: 1,
            softLimitMicros: 10,
            hardLimitMicros: 20,
            cpuSecondMicros: 1,
            gibSecondMicros: 1,
          },
        })
      }
    })
  }, 20000)

  beforeEach(async () => {
    await pool.query("TRUNCATE sc_usage,sc_runs CASCADE")
    await writeFile(join(root, "trust"), trust, { mode: 0o600 })
  })
  afterAll(async () => {
    await pool?.end()
    if (admin) {
      try {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      } finally {
        await admin.end()
      }
    }
  })

  it("streams over 50,000 rows in each section, including a full final source batch", async () => {
    const count = 51200
    const last = "2025-01-01T00:00:01.000Z"
    const retry = "2025-01-01T00:00:00.500Z"
    await pool.query(
      `INSERT INTO sc_usage(project_id,entry_id,resource_id,meter,rule,evidence,fingerprint,dimension,
         start_at,end_at,recorded_at,units,micros,disposition)
       SELECT 'alpha','src-'||lpad(n::text,5,'0'),'disk-'||n,'replica_byte_ms','r1','proof','private',
         n::text,$1,$2,CASE WHEN n=1 THEN $2::timestamptz ELSE $3::timestamptz END,7,0,'confirmed'
       FROM generate_series(1,$4::int) n`,
      [from, to, last, count],
    )
    await pool.query(
      `INSERT INTO sc_usage_duplicates(project_id,source_id,canonical_id,recorded_at)
       SELECT 'alpha','alt-'||lpad(n::text,5,'0'),'src-00001',$1 FROM generate_series(1,$2::int) n`,
      [retry, count + 1],
    )
    const summary = cli()
    const hash = createHash("sha256")
    const file = await open(output)
    let i = 0,
      bytes = 0
    const counts = { sources: count, duplicates: count + 1 }
    try {
      for await (const line of file.readLines()) {
        const row = JSON.parse(line)
        assert.equal(line, JSON.stringify(row))
        hash.update(`${line}\n`)
        bytes += Buffer.byteLength(line) + 1
        if (i === 0) assert.deepEqual(row, header(row.readAt))
        else if (i <= count)
          assert.deepEqual(row, {
            ...reading,
            entryId: `src-${String(i).padStart(5, "0")}`,
            resourceId: `disk-${i}`,
            recordedAt: i === 1 ? to : last,
          })
        else if (i <= count * 2 + 1)
          assert.deepEqual(row, {
            entryId: `alt-${String(i - count).padStart(5, "0")}`,
            canonicalId: "src-00001",
            recordedAt: retry,
          })
        else assert.deepEqual(row, counts)
        i++
      }
    } finally {
      await file.close()
    }
    expect(i).toBe(count * 2 + 3)
    const info = await stat(output)
    expect(info.mode & 0o077).toBe(0)
    expect(info.size).toBe(bytes)
    expect(summary).toEqual({ ...counts, bytes, sha256: hash.digest("hex") })
    expect((await readdir(root)).sort()).toEqual(["ledger.ndjson", "trust"])
  }, 60000)

  it("checks the combined delivery limit before the header", async () => {
    await transaction(pool, (db) => new SchedulerTx(db).recordUsage(projectId, reading))
    const db = await pool.connect()
    try {
      // Exercise the PostgreSQL count without storing two million test rows.
      // Deliberately stop at the header for the exact-limit case.
      const stop = async () => {
        throw new Error("header reached")
      }
      for (const aliases of [1_999_999, 2_000_000]) {
        await db.query(`CREATE OR REPLACE TEMP VIEW sc_usage_duplicates AS
          SELECT 'alpha'::text AS project_id,'retry-'||n AS source_id,
            'source'::text AS canonical_id,now() AS recorded_at
          FROM generate_series(1,${aliases}) n`)
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        await expect(
          new SchedulerTx(db).streamSettlement(projectId, from, split, to, {
            header: stop,
            batch: stop,
          }),
        ).rejects.toThrow(aliases === 2_000_000 ? "ledger_export_too_large" : "header reached")
        await db.query("ROLLBACK")
      }
    } finally {
      db.release(true)
    }
  }, 30000)

  it("links adjustments across batches and counts half-open successes for just one project", async () => {
    const entries = await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      await tx.recordUsage("bravo", reading)
      await tx.recordUsage("bravo", { ...reading, entryId: "foreign" })
      await tx.recordUsage(projectId, { ...reading, entryId: "at-to", startAt: to })
      await tx.recordUsage(projectId, { ...reading, entryId: "at-from", endAt: from })
      await tx.recordUsage(projectId, reading)
      await db.query(
        `INSERT INTO sc_usage(project_id,entry_id,resource_id,meter,rule,evidence,fingerprint,dimension,
           start_at,end_at,units,micros,disposition)
         SELECT 'alpha','item-'||n,'disk-'||n,'idle_ms','r1','proof','private',n::text,$1,$2,1,0,'confirmed'
         FROM generate_series(1,512) n`,
        [from, to],
      )
      await tx.reverseUsage(projectId, "source", "undo", "review")
      await tx.recordUsage(projectId, {
        ...reading,
        entryId: "replacement",
        corrects: "source",
        units: 8,
      })
      await db.query(
        `INSERT INTO sc_runs(run_id,project_id,operation_id,credential_id,cpus,memory_mb,timeout_seconds,
           image,rates,reserve,state,cleanup,deadline,finished_at)
         SELECT n::text,project,n::text,'service',1,32,1,'image','{}',0,state,true,at_time,at_time
         FROM (VALUES (1,'alpha','succeeded',$1::timestamptz),(2,'alpha','succeeded',$2::timestamptz),
           (3,'alpha','succeeded',$3::timestamptz),(4,'bravo','succeeded',$1),
           (5,'alpha','failed',$1),(6,'alpha','succeeded',$2)) AS r(n,project,state,at_time)`,
        [from, split, to],
      )
      return tx.ledger(projectId, from, to)
    })
    expect(entries).toHaveLength(516)
    cli()
    const rows = (await readFile(output, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(rows).toEqual([header(rows[0].readAt, 1, 2), ...entries, { sources: 516, duplicates: 0 }])
  })

  it("rejects extra inputs and unauthorized scope, and never replaces an empty capture or a symlink", async () => {
    expect(() => cli(request, [])).toThrow("invalid_arguments")
    expect(() => cli(request, [output, "extra"])).toThrow("invalid_arguments")
    expect(() => cli({ ...request, successes: 1 })).toThrow("invalid_input")
    expect(() => cli({ ...request, split: to })).toThrow("invalid_window")
    expect(() => cli({ ...request, scope: { poolId, projects } })).toThrow("single_project_required")
    expect(() => cli({ ...request, scope: { ...scope, poolId: "other" } })).toThrow("outside_allowlist")
    expect(await readdir(root)).toEqual(["trust"])
    cli()
    const data = await readFile(output, "utf8")
    const start = JSON.parse(data.split("\n")[0] ?? "")
    expect(data).toBe(`${JSON.stringify(header(start.readAt))}\n{"sources":0,"duplicates":0}\n`)
    expect(() => cli()).toThrow("output_exists")
    const alias = join(root, "alias")
    await symlink(output, alias)
    expect(() => cli(request, [alias])).toThrow("output_exists")
    expect(await readFile(output, "utf8")).toBe(data)
  }, 20000)

  it("refuses broken or cyclic corrections even when posting times coincide", async () => {
    await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      await tx.recordUsage(projectId, { ...reading, startAt: "2023-12-31T00:00:00.000Z", endAt: from })
      await tx.reverseUsage(projectId, "source", "undo", "review")
      await tx.recordUsage(projectId, { ...reading, entryId: "fix", corrects: "source" })
    })
    expect(() => cli()).toThrow("incomplete_ledger")
    await pool.query("DELETE FROM sc_usage WHERE entry_id='fix'")
    await pool.query("UPDATE sc_usage SET start_at=$1, end_at=$2, recorded_at=$2", [from, to])
    await pool.query("UPDATE sc_usage SET corrects=entry_id WHERE entry_id='source'")
    expect(() => cli()).toThrow("incomplete_ledger")
    expect(await readdir(root)).toEqual(["trust"])
  }, 10000)

  it("rejects an alternate pointing to a reversal without silently dropping it", async () => {
    await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      await tx.recordUsage(projectId, reading)
      await tx.reverseUsage(projectId, "source", "undo", "review")
      await db.query(
        `INSERT INTO sc_usage_duplicates(project_id,source_id,canonical_id)
         VALUES ('alpha','retry','undo')`,
      )
    })
    expect(() => cli()).toThrow("incomplete_ledger")
    expect(await readdir(root)).toEqual(["trust"])
  })

  it("rejects colliding IDs, future postings and sub-millisecond inversion before publishing", async () => {
    await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      await tx.recordUsage(projectId, reading)
      await tx.recordUsage(projectId, { ...reading, entryId: "retry" })
    })
    await pool.query("UPDATE sc_usage SET recorded_at=$1::timestamptz+interval '1 microsecond'", [to])
    await pool.query("UPDATE sc_usage_duplicates SET recorded_at=$1", [to])
    expect(() => cli()).toThrow("incomplete_ledger")
    await pool.query("UPDATE sc_usage_duplicates SET recorded_at=now()+interval '1 day'")
    expect(() => cli()).toThrow("incomplete_ledger")
    await pool.query("UPDATE sc_usage_duplicates SET recorded_at=now(),source_id=canonical_id")
    expect(() => cli()).toThrow("incomplete_ledger")
    await pool.query("DELETE FROM sc_usage_duplicates")
    await pool.query("UPDATE sc_usage SET recorded_at=now()+interval '1 day'")
    expect(() => cli()).toThrow("incomplete_ledger")
    await pool.query("UPDATE sc_usage SET recorded_at=now(),micros=9007199254740992")
    expect(() => cli()).toThrow("incomplete_ledger")
    expect(await readdir(root)).toEqual(["trust"])
  }, 15000)

  it("keeps later deliveries out of both cursors and discards an aborted commit", async () => {
    await transaction(pool, (db) => new SchedulerTx(db).recordUsage(projectId, reading))
    await expect(
      publishLedger(output, (write) =>
        transaction(
          pool,
          async (db) => {
            const counts = await new SchedulerTx(db).streamSettlement(projectId, from, split, to, {
              header: async (readAt, windows) => {
                await write([{ readAt, windows }])
                await transaction(pool, async (other) => {
                  const tx = new SchedulerTx(other)
                  await tx.recordUsage(projectId, { ...reading, entryId: "late", resourceId: "other" })
                  await tx.recordUsage(projectId, { ...reading, entryId: "retry" })
                })
              },
              batch: write,
            })
            expect(counts).toEqual({ sources: 1, duplicates: 0 })
            expect((await readdir(root)).includes("ledger.ndjson")).toBe(false)
            // Leave PostgreSQL in the aborted state. COMMIT must return ROLLBACK.
            await expect(db.query("SELECT 1/0")).rejects.toMatchObject({ code: "22012" })
            return counts
          },
          true,
        ),
      ),
    ).rejects.toThrow("state_unavailable")
    expect(await readdir(root)).toEqual(["trust"])
    expect(cli()).toMatchObject({ sources: 2, duplicates: 1 })
  })
})
