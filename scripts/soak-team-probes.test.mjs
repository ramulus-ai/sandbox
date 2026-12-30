// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { reportProbes } from "./soak-team-probes.mjs"

const hash = (s) => createHash("sha256").update(s).digest("hex")
const prefix = "private_"
const row = {
  project_id: "alpha",
  run_id: "private_run",
  attempt_id: "private_attempt",
  node_id: "private_worker0",
  job_id: `job_${"a".repeat(32)}`,
  cleanup_receipt: `cleanup_${"b".repeat(32)}`,
  state: "timed_out",
  probe: 1,
  attempt: 1,
  current_attempt: true,
  cleanup: true,
  intent_at: new Date(0),
  started_at: new Date(490),
  lease_until: new Date(3000),
  closed_at: new Date(2940),
}
const job = {
  runtime: "dedicated",
  nodeId: row.node_id,
  runId: row.run_id,
  projectId: row.project_id,
  attemptId: row.attempt_id,
  jobId: row.job_id,
  phase: "settled",
  containerId: "c".repeat(64),
  completion: {
    outcome: "timed_out",
    durationMs: 1800,
    cleanupMs: 680,
    cleanupReceipt: row.cleanup_receipt,
  },
}
function encode(data) {
  return JSON.stringify({ version: 1, data, checksum: hash(JSON.stringify(data)) })
}

async function fixture(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "probe-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = join(dir, "peer0", "state")
  await mkdir(state, { recursive: true, mode: 0o700 })
  const file = join(state, `${hash(row.attempt_id)}.json`)
  const save = (data) => writeFile(file, encode(data), { mode: 0o600 })
  const output = join(dir, "probes.json")
  const messages = []
  const context = { diagnostic: (message) => messages.push(message) }
  async function snapshot(rows, evidence) {
    messages.length = 0
    const pool = { query: async () => ({ rows }) }
    await reportProbes(context, pool, dir, prefix, evidence)
    assert.doesNotMatch(messages.join(""), /private|alpha|bravo|job_|cleanup_|cccccccc|secret|[/]/)
    return JSON.parse(messages[0])
  }
  return { dir, file, save, output, messages, snapshot, context }
}

test("the saved probe separates scheduler headroom from local runtime and cleanup", async (t) => {
  const { dir, output, snapshot, save } = await fixture(t)
  await save({ ...job, command: ["secret"], path: dir, token: "secret" })
  const result = await snapshot([row], dir)
  assert.equal(result.timeoutSeconds, 3)
  assert.equal(result.truncated, false)
  assert.equal((await stat(output)).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), result)
  assert.deepEqual(result.samples, [
    {
      project: 0,
      probe: 1,
      attempt: 1,
      worker: 0,
      current: true,
      state: "timed_out",
      cleanup: true,
      unknownDuration: false,
      projectHeld: false,
      intent: true,
      acknowledged: true,
      closed: true,
      leaseMs: 3000,
      intentToStartMs: 490,
      intentToCloseMs: 2940,
      startHeadroomMs: 2510,
      closeHeadroomMs: 60,
      staleStartHeadroomMs: null,
      staleFinishHeadroomMs: null,
      leaseLost: false,
      local: { phase: "settled", outcome: "timed_out", durationMs: 1800, cleanupMs: 680 },
    },
  ])
})

test("the interrupted caller can leave a locally cleaned run in recovery with a late finish", async (t) => {
  const { dir, output, snapshot, save, messages } = await fixture(t)
  await save({ ...job, phase: "cleaned" })
  const failed = {
    ...row,
    probe: 2,
    state: "recovery",
    cleanup: false,
    closed_at: null,
    cleanup_receipt: null,
    lease_lost: new Date(3600),
    stale_finish: new Date(3170),
    project_held: true,
  }
  const result = await snapshot([failed], dir)
  const [sample] = result.samples
  assert.equal(sample.probe, 2)
  assert.equal(sample.projectHeld, true)
  assert.equal(sample.cleanup, false)
  assert.equal(sample.leaseLost, true)
  assert.equal(sample.staleFinishHeadroomMs, -170)
  assert.equal(sample.closeHeadroomMs, null)
  assert.equal(sample.local.phase, "cleaned")
  await snapshot([row], dir)
  assert.equal(messages.length, 2)
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), result)
})

test("both pairs use their own worker receipts even if a peer journal is missing", async (t) => {
  const { dir, snapshot, save } = await fixture(t)
  await save(job)
  const peer = (probe) => ({
    ...row,
    project_id: "bravo",
    node_id: "private_worker1",
    probe,
    run_id: `private_peer${probe}`,
    attempt_id: `private_offer${probe}`,
  })
  const replacement = {
    ...row,
    node_id: "private_worker2",
    probe: 2,
    run_id: "private_next",
    attempt_id: "private_next_offer",
    state: "running",
    cleanup: false,
    closed_at: null,
    cleanup_receipt: null,
  }
  const state = join(dir, "peer2", "state")
  await mkdir(state, { recursive: true, mode: 0o700 })
  const data = {
    ...job,
    nodeId: replacement.node_id,
    runId: replacement.run_id,
    attemptId: replacement.attempt_id,
    phase: "launched",
    completion: undefined,
  }
  await writeFile(join(state, `${hash(replacement.attempt_id)}.json`), encode(data), { mode: 0o600 })
  const { samples } = await snapshot([row, peer(1), replacement, peer(2)])
  assert.deepEqual(
    samples.map((s) => [s.project, s.probe, s.worker, s.local?.phase]),
    [
      [0, 1, 0, "settled"],
      [1, 1, 1, undefined],
      [0, 2, 2, "launched"],
      [1, 2, 1, undefined],
    ],
  )
})

test("missing acknowledgement, unknown duration and measured zero stay distinct", async (t) => {
  const { save, snapshot } = await fixture(t)
  for (const durationMs of [null, 0]) {
    await save({ ...job, completion: { ...job.completion, durationMs } })
    const {
      samples: [sample],
    } = await snapshot([
      {
        ...row,
        job_id: null,
        started_at: null,
        unknown_duration: durationMs === null,
        stale_start: new Date(3010),
      },
    ])
    assert.equal(sample.acknowledged, false)
    assert.equal(sample.intentToStartMs, null)
    assert.equal(sample.startHeadroomMs, null)
    assert.equal(sample.staleStartHeadroomMs, -10)
    assert.equal(sample.unknownDuration, durationMs === null)
    assert.equal(sample.local.durationMs, durationMs)
  }
})

test("earlier offers do not inherit a later start and unassigned probes remain visible", async (t) => {
  const { snapshot, save } = await fixture(t)
  await save({ ...job, phase: "returned", completion: undefined })
  const {
    samples: [offer, unassigned],
  } = await snapshot([
    { ...row, current_attempt: false, intent_at: null },
    {
      ...row,
      attempt_id: null,
      current_attempt: null,
      node_id: null,
      intent_at: null,
      job_id: null,
      started_at: null,
      closed_at: null,
      state: "queued",
      cleanup: false,
    },
  ])
  assert.equal(offer.acknowledged, false)
  assert.equal(offer.leaseMs, null)
  assert.equal(offer.closeHeadroomMs, null)
  assert.deepEqual(offer.local, { phase: "returned" })
  assert.equal(unassigned.attempt, null)
  assert.equal(unassigned.current, null)
  assert.equal(unassigned.local, null)
  assert.equal(unassigned.state, "queued")
})

test("unsafe, mismatched and malformed receipts cannot inject evidence or suppress server facts", async (t) => {
  const { file, dir, save, snapshot } = await fixture(t)
  async function unavailable() {
    const {
      samples: [sample],
    } = await snapshot([row])
    assert.equal(sample.local, null)
    assert.equal(sample.intentToCloseMs, 2940)
  }
  await unavailable()
  for (const change of [
    { attemptId: "secret" },
    { runId: "secret" },
    { nodeId: "secret" },
    { projectId: "secret" },
    { jobId: "secret" },
    { phase: "secret" },
    { phase: "launched" },
    { padding: "x".repeat(8192) },
    ...[
      { durationMs: -1 },
      { durationMs: 3001 },
      { cleanupMs: 0.5 },
      { cleanupMs: "secret" },
      { outcome: "secret" },
      { cleanupReceipt: "secret" },
    ].map((c) => ({ completion: { ...job.completion, ...c } })),
  ]) {
    await save({ ...job, ...change })
    await unavailable()
  }
  await writeFile(file, "malformed secret")
  await unavailable()
  await writeFile(file, encode(job).replace("1800", "1801"))
  await unavailable()
  await save(job)
  await chmod(file, 0o644)
  await unavailable()
  await rm(file)
  const target = join(dir, "other")
  await writeFile(target, encode(job), { mode: 0o600 })
  await symlink(target, file)
  await unavailable()
})

test("extra samples are marked and diagnostics cannot replace the drill failure", async (t) => {
  const { dir, output, snapshot, context, messages } = await fixture(t)
  const result = await snapshot(Array(17).fill(row))
  assert.equal(result.samples.length, 16)
  assert.equal(result.truncated, true)
  const pool = {
    query: async () => {
      throw new Error("secret")
    },
  }
  const failure = new Error("original")
  async function rehearse() {
    try {
      throw failure
    } finally {
      await reportProbes(context, pool, dir, prefix, dir)
    }
  }
  await assert.rejects(rehearse(), (e) => e === failure)
  assert.doesNotMatch(messages.join(""), /secret/)
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), {
    event: "timeoutProbes",
    timeoutSeconds: 3,
    unavailable: true,
  })
  // The second write collides with the first file and the reporter is gone.
  context.diagnostic = () => {
    throw new Error("closed")
  }
  await assert.rejects(rehearse(), (e) => e === failure)
})
