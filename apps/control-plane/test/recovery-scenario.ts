// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { type Offer, type RunView, Scheduler, SchedulerTx, type StartGrant } from "@sandbox/control"
import type { Pool } from "pg"
import { createApp, provision, transaction } from "../src/index.ts"
import { provisionNode } from "../src/provision.ts"
import { fixtureProvider, issuer, login, origin } from "./identity.ts"
import { type identities, type Send, withNode } from "./recovery-node.ts"

type Tls = Awaited<ReturnType<typeof identities>>
type App = Awaited<ReturnType<typeof createApp>>
type Account = { id: string; token: string }
type Intent = { key: string; submission: RunView }
const projectId = "rehearsal"
const poolId = "private"
const nodeId = "worker"
const imageDigest = `sha256:${"1".repeat(64)}`
const inventory = {
  bootId: "boot1",
  attempts: [],
  images: [imageDigest],
  runtime: "dedicated",
  storage: true,
  defaultDeny: true,
  hardQuota: true,
}
const base = `${origin}/v2/projects/${projectId}`
const payload = (volumeId: string) => ({ volumeId, command: ["true"], queueSeconds: 600 })
const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`
const originalHead = digest("committed")
const nextHead = digest("replacement")
const bearer = ({ token }: Account) => ({ Authorization: `Bearer ${token}` })

function api(app: App, headers: Record<string, string>) {
  return async <T = unknown>(
    path: string,
    status: number,
    body?: object,
    key: string = randomUUID(),
    match?: string,
  ) => {
    const response = await app.request(
      base + path,
      body === undefined
        ? { headers }
        : {
            method: "POST",
            headers: {
              ...headers,
              "Content-Type": "application/json",
              "Idempotency-Key": key,
              ...(match ? { "If-Match": match } : {}),
            },
            body: JSON.stringify(body),
          },
    )
    const data = (await response.json()) as { error?: { code: string } }
    assert.equal(
      response.status,
      status,
      `${path.split("/")[1]}: ${data.error?.code ?? response.status}`,
    )
    return data as T
  }
}
type Api = ReturnType<typeof api>

async function submit(client: Api, volumeId: string) {
  const key = randomUUID()
  const submission = await client<RunView>("/runs", 202, payload(volumeId), key)
  assert.equal(submission.state, "queued")
  return { key, submission }
}

async function grant(send: Send, intent: Intent) {
  const offer = await send<Offer>({ action: "claim" })
  assert.equal(offer?.runId, intent.submission.runId)
  assert(offer.volumeGeneration && offer.volumeId)
  assert.equal(offer.volumeId, intent.submission.volumeId)
  const request = { action: "authorizeStart", attemptId: offer.attemptId }
  const start = await send<StartGrant>(request)
  assert.equal(start.volumeGeneration, offer.volumeGeneration)
  assert.deepEqual(start.command, ["true"])
  await send(request, "invalid_lease")
  const started = await send<{ accepted: boolean }>({
    action: "started",
    attemptId: offer.attemptId,
    jobId: randomUUID(),
  })
  assert(started.accepted)
  return {
    attemptId: offer.attemptId,
    generation: offer.volumeGeneration,
    projectId,
    volumeId: offer.volumeId,
    method: "storage_revoked" as const,
    receipt: randomUUID(),
  }
}

export async function seed(pool: Pool, tls: Tls) {
  await transaction(pool, async (db) => {
    const tx = new SchedulerTx(db)
    await provision(db, tx, {
      organizationId: "lab",
      organizationName: "Lab",
      issuer,
      ownerSubject: "owner",
      projectId,
      projectName: "Recovery",
      policy: {
        trustDomain: "lab",
        poolId,
        arch: "arm64",
        imageDigest,
        maxConcurrent: 1,
        maxQueued: 10,
        softLimitMicros: 100000,
        hardLimitMicros: 200000,
        cpuSecondMicros: 1,
        gibSecondMicros: 1,
      },
    })
    await provisionNode(db, tx, {
      projectId,
      node: {
        nodeId,
        poolId,
        arch: "arm64",
        location: "lab",
        failureDomain: "one",
        fingerprint: tls.fingerprint,
        capacity: 1,
        cpus: 2,
        memoryMB: 1024,
        images: [imageDigest],
      },
    })
    for (const volumeId of ["active", "waiting"])
      await tx.registerVolume({ volumeId, projectId, location: "lab" })
  })
  const provider = fixtureProvider()
  const app = await createApp({
    pool,
    origin,
    identity: provider.identity,
    queue: (db) => new SchedulerTx(db),
  })
  const owner = await login(app, provider)
  const admin = api(app, owner)
  const issue = (name: string) =>
    admin<Account>("/service-accounts", 201, {
      name,
      permissions: ["runs:read", "runs:submit"],
      volumeIds: ["active", "waiting"],
      ttlSeconds: 600,
    })
  const active = await issue("active")
  const revoked = await issue("revoked")
  const client = api(app, bearer(active))
  const running = await submit(client, "active")
  const fence = await withNode(new Scheduler(pool), tls, async (send) => {
    assert.equal(await send({ action: "heartbeat", inventory }), "ready")
    const fence = await grant(send, running)
    await send({
      action: "publishVolume",
      attemptId: fence.attemptId,
      generation: fence.generation,
      expected: null,
      head: originalHead,
    })
    return fence
  })
  const waiting = await submit(client, "waiting")
  await api(app, bearer(revoked))("/runs", 200)
  await admin(`/service-accounts/${revoked.id}/revoke`, 200, {}, randomUUID(), '"1"')
  await api(app, bearer(revoked))("/runs", 401)
  return { active, revoked, owner, running, waiting, fence }
}

type State = Awaited<ReturnType<typeof seed>>

async function receipts(pool: Pool, app: App, state: State) {
  const client = api(app, bearer(state.active))
  for (const { key, submission } of [state.running, state.waiting]) {
    const { runId, operationId, volumeId } = submission
    assert(volumeId)
    const path = `/operations/by-key/${key}`
    const receipt = await client<{ id: string; resourceId: string }>(path, 200)
    assert.equal(receipt.id, operationId)
    assert.equal(receipt.resourceId, runId)
    assert.deepEqual(await client(`/operations/${operationId}`, 200), receipt)
    await api(app, state.owner)(path, 404)
    await api(app, bearer(state.revoked))(path, 401)
    assert.deepEqual(await client("/runs", 202, payload(volumeId), key), submission)
    await client("/runs", 409, { ...payload(volumeId), command: ["false"] }, key)
    const linked = await pool.query(
      `SELECT FROM cp_receipts c
      JOIN sc_receipts s USING(project_id,operation_id,credential_id)
      JOIN sc_runs r USING(project_id,operation_id,credential_id,run_id)
      JOIN cp_audit a USING(project_id,operation_id)
      JOIN cp_delivery d ON d.seq=a.seq
      WHERE c.operation_id=$1 AND r.run_id=$2 AND c.resource_id=r.run_id AND a.action='run.submit'`,
      [operationId, runId],
    )
    assert.equal(linked.rowCount, 1)
  }
  const queue = await client<{ items: RunView[] }>("/runs", 200)
  assert.deepEqual(
    queue.items.map((r) => r.runId).sort(),
    [state.running.submission.runId, state.waiting.submission.runId].sort(),
  )
  return client
}

function blocked(code: string) {
  return { name: "SchedulerError", status: 409, code }
}

async function rejectStale(send: Send, state: State) {
  const { attemptId, generation } = state.fence
  await send({ action: "authorizeStart", attemptId }, "invalid_lease")
  assert.deepEqual(await send({ action: "renew", attemptId }), {
    accepted: false,
    reason: "stale_attempt",
  })
  assert.deepEqual(
    await send({
      action: "finish",
      attemptId,
      completion: { outcome: "succeeded", durationMs: 1, cleanupReceipt: "obsolete" },
    }),
    { accepted: false, reason: "stale_attempt" },
  )
  await send(
    { action: "publishVolume", attemptId, generation, expected: originalHead, head: nextHead },
    "fenced",
  )
}

export async function recover(pool: Pool, tls: Tls, state: State, stage: "promotion" | "restore") {
  const scheduler = new Scheduler(pool)
  const { running, waiting, fence } = state
  const restored = stage === "restore"
  // No transport or intake is started against a replacement before this commits.
  await scheduler.transaction((tx) => tx.freeze(poolId, true, stage))
  const app = await createApp({ pool, origin, queue: (db) => new SchedulerTx(db) })
  const client = await receipts(pool, app, state)
  if (!restored) {
    const uncertain = await pool.query(
      "SELECT lease_until>clock_timestamp() AS unexpired FROM sc_attempts WHERE attempt_id=$1",
      [fence.attemptId],
    )
    assert.equal(uncertain.rows[0].unexpired, true, "Test requires failover before natural lease expiry")
  }
  const run = (intent: Intent) => client<RunView>(`/runs/${intent.submission.runId}`, 200)
  assert.equal((await run(running)).state, restored ? "interrupted" : "recovery")
  assert.equal((await run(waiting)).state, "recovery")
  const denied = await client<{ error: { code: string } }>("/runs", 503, payload("waiting"))
  assert.equal(denied.error.code, "pool_frozen")
  const resume = () => scheduler.transaction((tx) => tx.freeze(poolId, false, "checked"))
  await assert.rejects(resume(), blocked("reconciliation_required"))
  const queued = (revokedThrough?: string) =>
    scheduler.transaction((tx) =>
      tx.reconcileRestore(projectId, waiting.submission.runId, {
        result: "never_started",
        inventoryReceipt: `inventory_${stage}`,
        ...(revokedThrough ? { storage: { receipt: `storage_${stage}`, revokedThrough } } : {}),
      }),
    )
  await assert.rejects(queued(), blocked("storage_proof_required"))
  await withNode(scheduler, tls, async (send) => {
    const attempt = { attemptId: fence.attemptId, volumeGeneration: fence.generation }
    assert.equal(
      await send({ action: "heartbeat", inventory: { ...inventory, attempts: [attempt] } }),
      "quarantined",
    )
    const orders = await send<{ attemptId: string; action: string }[]>({ action: "orders" })
    assert.deepEqual(
      orders.map(({ attemptId, action }) => ({ attemptId, action })),
      restored ? [] : [{ attemptId: fence.attemptId, action: "stop" }],
    )
    await rejectStale(send, state)
    assert.equal(await send({ action: "claim" }), null)
    if (!restored) {
      await assert.rejects(
        scheduler.transaction((tx) => tx.rejoin(nodeId, "early")),
        blocked("reconciliation_required"),
      )
      await assert.rejects(
        scheduler.transaction((tx) =>
          tx.reconcileRestore(projectId, running.submission.runId, {
            result: "never_started",
            inventoryReceipt: "invalid",
          }),
        ),
        blocked("not_recovering"),
      )
      const resolve = () =>
        scheduler.transaction((tx) =>
          tx.resolve(fence.attemptId, {
            outcome: "interrupted",
            durationMs: null,
            cleanupReceipt: "cleanup_active",
          }),
        )
      await assert.rejects(resolve(), blocked("storage_proof_required"))
      await assert.rejects(
        scheduler.transaction((tx) => tx.fence({ ...fence, generation: "999" })),
        blocked("fence_mismatch"),
      )
      await scheduler.transaction((tx) => tx.fence(fence))
      assert.equal((await resolve()).state, "interrupted")
      await assert.rejects(resume(), blocked("reconciliation_required"))
    } else {
      await assert.rejects(queued("0"), blocked("fence_mismatch"))
    }
    assert.equal((await queued(restored ? "4" : "2")).state, "queued")
    assert.equal(await send({ action: "heartbeat", inventory }), "quarantined")
    await scheduler.transaction((tx) => tx.rejoin(nodeId, "clean_inventory"))
    assert.equal(await send({ action: "claim" }), null)
    await resume()
    await rejectStale(send, state)
    const { rows } = await pool.query("SELECT generation, head FROM sc_volumes WHERE volume_id='active'")
    assert.deepEqual(rows, [{ generation: String(BigInt(fence.generation) + 1n), head: originalHead }])
    assert.equal((await run(waiting)).state, "queued")
    const usage = await scheduler.snapshot((tx) => tx.usage(projectId))
    assert.equal(usage.unknown, 1)
    assert.equal(usage.spentMicros, 0)
    assert(usage.reservedMicros > 0)
    if (restored) {
      // Reports and storage receipts are synthetic. No user commands run.
      for (const intent of [waiting, await submit(client, "active")]) {
        const next = await grant(send, intent)
        const { generation, attemptId, volumeId } = next
        if (volumeId === "active") {
          assert(BigInt(generation) > BigInt(fence.generation) + 1n)
          await rejectStale(send, state)
          await send(
            {
              action: "publishVolume",
              attemptId,
              generation: fence.generation,
              expected: originalHead,
              head: nextHead,
            },
            "fenced",
          )
          await send({
            action: "publishVolume",
            attemptId,
            generation,
            expected: originalHead,
            head: nextHead,
          })
        } else assert(BigInt(generation) > 4n)
        await scheduler.transaction((tx) => tx.fence(next))
        const result = await send<{ accepted: boolean }>({
          action: "finish",
          attemptId,
          completion: { outcome: "succeeded", durationMs: 1, cleanupReceipt: randomUUID() },
        })
        assert(result.accepted)
        assert.equal((await run(intent)).state, "succeeded")
      }
      assert.equal(await send({ action: "claim" }), null)
      const finalUsage = await scheduler.snapshot((tx) => tx.usage(projectId))
      assert.equal(finalUsage.unknown, 1)
      const holds = await pool.query(
        "SELECT sum(hold) AS held FROM sc_usage WHERE disposition='unknown'",
      )
      assert.equal(finalUsage.reservedMicros, Number(holds.rows[0].held))
      const counts =
        await pool.query(`SELECT count(*)::int AS total,count(DISTINCT run_id)::int AS unique_runs,
        count(*) FILTER(WHERE closed_at IS NULL)::int AS open FROM sc_attempts WHERE intent_at IS NOT NULL`)
      assert.deepEqual(counts.rows, [{ total: 3, unique_runs: 3, open: 0 }])
      assert.equal(
        (await pool.query("SELECT head FROM sc_volumes WHERE volume_id='active'")).rows[0].head,
        nextHead,
      )
    }
  })
  console.log(
    JSON.stringify({
      step: stage,
      receipts: 2,
      ...(restored ? {} : { leaseStillValidAtFreeze: true }),
      revokedDenied: true,
      duplicateReplay: "same_receipt",
      stalePublish: "fenced",
      staleFinish: "rejected",
      unknownDuration: 1,
      queuedReconciled: true,
      ...(restored ? { distinctGrants: 3, openAttempts: 0 } : {}),
    }),
  )
}
