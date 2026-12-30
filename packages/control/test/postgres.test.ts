// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { request } from "node:https"
import { Pool } from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  costWindow,
  createNodeServer,
  type Entry,
  installScheduler,
  type Measurement,
  migrateScheduler,
  type NodePeer,
  Scheduler,
  SchedulerTx,
} from "../src/index.ts"
import { actor, approval, channel, imageDigest, input, inventory, node, policy } from "./fixtures.ts"

const connectionString = process.env.SANDBOX_TEST_POSTGRES
const project = actor.projectId
const volume = { projectId: project, volumeId: "volume", location: "disk" }
const completion = { outcome: "succeeded" as const, durationMs: 1500, cleanupReceipt: "clean_1" }
const schema = `scheduler_${randomUUID().replaceAll("-", "")}`

// Only an explicitly supplied, disposable test database. Keep even its
// default schema untouched, and drop only our randomly allocated namespace.
describe.skipIf(!connectionString)("PostgreSQL scheduler", () => {
  let admin: Pool
  let pool: Pool
  let scheduler: Scheduler
  let connection: Awaited<ReturnType<typeof channel>>
  let peer: NodePeer
  const tx = <T>(work: (t: SchedulerTx) => Promise<T>) => scheduler.transaction(work)
  const submit = (key = "submit_01", volumeId?: string) =>
    tx((t) => t.submit(actor, key, { ...input, ...(volumeId && { volumeId }) }))
  const ready = async () => {
    await tx((t) => t.provisionNode({ ...node, fingerprint: peer.fingerprint }))
    expect(await tx((t) => t.heartbeat(peer, inventory))).toBe("ready")
  }
  const claim = async () => {
    const offer = await tx((t) => t.claim(peer))
    if (!offer) throw Error("missing_offer")
    return offer
  }
  const start = async () => {
    const offer = await claim()
    expect(offer).not.toHaveProperty("command")
    const grant = await tx((t) => t.authorizeStart(peer, offer.attemptId))
    expect(grant.command).toEqual(input.command)
    const ack = await tx((t) => t.started(peer, offer.attemptId, "job_01"))
    expect(ack).toMatchObject({ accepted: true, value: { state: "running", jobId: "job_01" } })
    return grant
  }
  beforeAll(async () => {
    admin = new Pool({ connectionString, max: 1 })
    await admin.query(`CREATE SCHEMA ${schema}`)
    pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 6 })
    await Promise.all([migrateScheduler(pool), migrateScheduler(pool)])
    scheduler = new Scheduler(pool)
    connection = await channel()
    peer = connection.peer
  })
  afterAll(async () => {
    if (connection) await connection.close()
    if (pool) await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  })
  beforeEach(async () => {
    await pool.query("TRUNCATE sc_pools,sc_history CASCADE")
    await tx((t) => t.configureProject(policy))
  })
  it("releases a verified pre-start hold while retaining uncertain unacknowledged starts", async () => {
    await ready()
    for (const [i, durationMs] of [0, null].entries()) {
      const run = await submit(`before_start_${i}`)
      const { attemptId } = await claim()
      await tx((t) => t.authorizeStart(peer, attemptId))
      const hold = (await tx((t) => t.usage(project))).reservedMicros
      expect(hold).toBeGreaterThan(0)
      expect(
        await tx((t) =>
          t.finish(peer, attemptId, {
            outcome: "interrupted",
            durationMs,
            cleanupReceipt: `cleanup_${i}`,
            cleanupMs: 1,
          }),
        ),
      ).toMatchObject({ accepted: true, value: { state: "interrupted", cleanup: true } })
      expect(await tx((t) => t.usage(project))).toMatchObject({
        spentMicros: 0,
        reservedMicros: durationMs === 0 ? 0 : hold,
        unknown: i,
      })
      expect((await tx((t) => t.getRun(project, run.runId))).reason).toBe(
        durationMs === 0 ? undefined : "unknown_duration",
      )
    }
  })
  it("dispatches strict JSON on a dedicated mTLS listener and never replays command material", {
    timeout: 20000,
  }, async () => {
    const server = createNodeServer(scheduler, connection.tls)
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw Error("missing_address")
    const { port } = address
    function post(body: unknown, authenticated = true) {
      return new Promise<{ status: number | undefined; data: unknown }>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/node/v1",
            headers: { "Content-Type": "application/json" },
            agent: false,
            timeout: 5000,
            ...(authenticated ? connection.tls : { ca: connection.tls.ca }),
          },
          (res) => {
            let result = ""
            res.setEncoding("utf8")
            res.on("data", (chunk) => {
              result += chunk
            })
            res.on("error", reject)
            res.on("end", () => {
              try {
                resolve({ status: res.statusCode, data: JSON.parse(result) })
              } catch (e) {
                reject(e)
              }
            })
          },
        )
        req.on("error", reject)
        req.on("timeout", () => req.destroy(Error("timeout")))
        req.end(JSON.stringify(body))
      })
    }
    try {
      await expect(post({ action: "claim" }, false)).rejects.toThrow()
      expect(await post({ action: "claim" })).toMatchObject({
        status: 403,
        data: { error: { code: "node_unknown" } },
      })
      await tx((t) => t.provisionNode({ ...node, fingerprint: peer.fingerprint }))
      expect(await post({ action: "heartbeat", inventory: { ...inventory, storage: false } })).toEqual({
        status: 200,
        data: { result: "ready" },
      })
      expect(await post({ action: "fence" })).toMatchObject({ status: 400 })
      expect(await post({ action: "claim", nodeId: "another" })).toMatchObject({ status: 400 })
      await tx((t) => t.registerVolume(volume))
      await submit("persistent", "volume")
      expect(await post({ action: "claim" })).toEqual({ status: 200, data: { result: null } })
      const r = await submit()
      const result = await post({ action: "claim" })
      expect(result).toMatchObject({
        status: 200,
        data: { result: { runId: r.runId, projectId: project, nodeId: node.nodeId } },
      })
      const { attemptId } = (result.data as { result: { attemptId: string } }).result
      const startRequest = { action: "authorizeStart", attemptId }
      expect(await post(startRequest)).toMatchObject({
        status: 200,
        data: { result: { network: "none", command: input.command } },
      })
      expect(await post(startRequest)).toMatchObject({
        status: 409,
        data: { error: { code: "invalid_lease" } },
      })
      const orders = await post({ action: "orders" })
      expect(orders.data).toMatchObject({ result: [{ attemptId, action: "observe" }] })
      expect(JSON.stringify(orders)).not.toContain("echo")
      expect(await post({ action: "started", attemptId, jobId: "job" })).toMatchObject({
        data: { result: { accepted: true, value: { supportsExecutionStart: true } } },
      })
      expect(await post({ action: "renew", attemptId })).toMatchObject({
        data: { result: { accepted: true } },
      })
      expect(
        await post({
          action: "finish",
          attemptId,
          completion: { ...completion, executionStartedAt: "2026-01-01T00:00:00Z" },
        }),
      ).toMatchObject({ status: 400 })
      // A v1 node can still omit the optional observation.
      expect(await post({ action: "finish", attemptId, completion })).toMatchObject({
        data: { result: { accepted: true, value: { cleanup: true } } },
      })
      expect(await post({ action: "orders" })).toEqual({ status: 200, data: { result: [] } })
    } finally {
      server.close()
      await once(server, "close")
    }
  })
  it("drains multiple projects through the operator and revokes lease extension on isolation pause", async () => {
    await ready()
    await tx((t) => t.configureProject({ ...policy, projectId: "other" }))
    await submit()
    const g = await start()
    expect(await tx((t) => t.drainPoolNode("pool", "node", "approved_drain"))).toMatchObject([
      { projectId: project, attemptId: g.attemptId },
    ])
    expect(await tx((t) => t.renew(peer, g.attemptId))).toMatchObject({ accepted: true })
    await tx((t) => t.pause(project, "isolation", true, "pause_receipt"))
    expect(await tx((t) => t.orders(peer))).toMatchObject([{ attemptId: g.attemptId, action: "stop" }])
    expect(await tx((t) => t.renew(peer, g.attemptId))).toMatchObject({ accepted: false })
    expect(
      await tx((t) => t.finish(peer, g.attemptId, { ...completion, outcome: "interrupted" })),
    ).toMatchObject({ accepted: true })
  })
  it("isolates activity revisions for two projects on one pool", async () => {
    await ready()
    await tx((t) => t.configureProject({ ...policy, projectId: "other" }))
    const before = await tx((t) => t.projection("other", "member"))
    await submit()
    await claim()
    expect(await tx((t) => t.projection("other", "member"))).toEqual(before)
    expect(await tx((t) => t.events("other", "member", before.cursor))).toEqual([])
  })
  it("rolls back admissions, receipts, budget and publication with caller audit failure", async () => {
    const before = await scheduler.snapshot((t) => t.projection(project, "v1"))
    await expect(
      tx(async (t) => {
        await t.submit(actor, "rollback", input)
        throw Error("audit_unavailable")
      }),
    ).rejects.toThrow("audit_unavailable")
    expect(await tx((t) => t.projection(project, "v1"))).toEqual(before)
    await expect(tx((t) => t.byKey(actor, "rollback"))).rejects.toThrow("not_found")
  })
  it("serializes same-key retries and rejects changed inputs, unknown fields and cross-project reads", async () => {
    const first = await submit()
    const [a, b] = await Promise.all([submit("second_key"), submit("second_key")])
    expect(a).toEqual(b)
    expect(await tx((t) => t.owner(project, a.runId))).toBe(actor.credentialId)
    expect(await tx((t) => t.byKey(actor, "second_key"))).toEqual(a)
    expect(await tx((t) => t.byOperation(project, a.operationId))).toEqual(a)
    expect(await tx((t) => t.runs(project, 1, a.runId))).toEqual([first])
    await expect(tx((t) => t.submit(actor, "second_key", { ...input, cpus: 2 }))).rejects.toThrow(
      "idempotency_conflict",
    )
    await expect(
      tx((t) => t.submit(actor, "extra_key", { ...input, ...{ network: "host" } })),
    ).rejects.toThrow("invalid_request")
    await expect(tx((t) => t.getRun("other", a.runId))).rejects.toThrow("not_found")
    await expect(tx((t) => t.byKey({ ...actor, credentialId: "guest" }, "second_key"))).rejects.toThrow(
      "not_found",
    )
    expect(await tx((t) => t.projection("other", "auth"))).toMatchObject({
      runs: [],
      nodes: [],
      usage: { blocked: true },
    })
    await expect(submit("unknown_vol", "foreign")).rejects.toThrow("not_found")
  })
  it("settles a queued cancellation while a node waits to claim the same project", async () => {
    await ready()
    const run = await submit()
    const holder = await pool.connect()
    try {
      await holder.query("BEGIN")
      await holder.query("SELECT FROM sc_projects WHERE project_id=$1 FOR UPDATE", [project])
      // Wait until claim owns the pool and is blocked on this project. The
      // second balance update in cancel can recheck the parent foreign key.
      const pending = Promise.allSettled([tx((t) => t.claim(peer))])
      try {
        await expect
          .poll(
            async () => {
              const result = await holder.query(
                "SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))",
              )
              return result.rows.length
            },
            { interval: 10, timeout: 2000 },
          )
          .toBeGreaterThan(0)
        const cancel = await new SchedulerTx(holder).cancel(
          actor,
          "cancel_wait",
          run.runId,
          run.revision,
        )
        expect(cancel).toMatchObject({ state: "canceled", cleanup: true })
        await holder.query("COMMIT")
      } catch (error) {
        await holder.query("ROLLBACK")
        await pending
        throw error
      }
      expect(await pending).toEqual([{ status: "fulfilled", value: null }])
    } finally {
      holder.release()
    }
    const receipt = await tx((t) => t.byKey(actor, "cancel_wait"))
    expect(receipt).toMatchObject({ runId: run.runId, state: "canceled", cleanup: true })
    expect(await tx((t) => t.cancel(actor, "cancel_wait", run.runId, run.revision))).toEqual(receipt)
    expect(await tx((t) => t.usage(project))).toMatchObject({ reservedMicros: 0, spentMicros: 0 })
  })
  it("rejects a stale cancellation after a claim without creating a cancellation receipt", async () => {
    await ready()
    const run = await submit()
    const offer = await claim()
    await expect(tx((t) => t.cancel(actor, "cancel_wait", run.runId, run.revision))).rejects.toThrow(
      "revision_mismatch",
    )
    await expect(tx((t) => t.byKey(actor, "cancel_wait"))).rejects.toThrow("not_found")
    expect(offer.runId).toBe(run.runId)
    expect((await tx((t) => t.usage(project))).reservedMicros).toBeGreaterThan(0)
  })
  it("caps parallel admissions, applies versioned cancellation and expires unassigned work", async () => {
    await tx((t) => t.configureProject({ ...policy, hardLimitMicros: 6600 }))
    const both = await Promise.allSettled([submit(), submit("submit_02")])
    expect(both.filter((v) => v.status === "fulfilled")).toHaveLength(1)
    expect(await tx((t) => t.usage(project))).toMatchObject({
      reservedMicros: 6600,
      blocked: true,
      warning: true,
    })
    const [run] = await tx((t) => t.runs(project))
    if (!run) throw Error("missing_run")
    await expect(tx((t) => t.cancel(actor, "cancel_01", run.runId, "2"))).rejects.toThrow(
      "revision_mismatch",
    )
    const canceled = await tx((t) => t.cancel(actor, "cancel_01", run.runId, "1"))
    expect(canceled).toMatchObject({ cleanup: true, state: "canceled" })
    expect(await tx((t) => t.cancel(actor, "cancel_01", run.runId, "1"))).toEqual(canceled)
    const expiring = await submit("expire_01")
    await pool.query("UPDATE sc_runs SET deadline=now()-interval '1 second' WHERE run_id=$1", [
      expiring.runId,
    ])
    expect(await tx((t) => t.sweep())).toBe(1)
    expect(await tx((t) => t.getRun(project, expiring.runId))).toMatchObject({
      state: "timed_out",
      cleanup: true,
    })
    expect((await tx((t) => t.usage(project))).reservedMicros).toBe(0)
  })
  it("keeps cursor continuity, detects auth changes, protects pending deliveries and identifies gaps", async () => {
    const s = await tx((t) => t.projection(project, "member.1"))
    const run = await submit()
    const list = await tx((t) => t.events(project, "member.1", s.cursor))
    expect(list[0]?.previous).toBe(s.cursor)
    expect(list[1]?.previous).toBe(list[0]?.id)
    expect(list.some((e) => e.resourceId === run.runId)).toBe(true)
    expect(JSON.stringify(list)).not.toContain("echo")
    await expect(tx((t) => t.events(project, "member.2", s.cursor))).rejects.toThrow("cursor_expired")
    const batch = await tx((t) => t.outbox())
    expect(await tx((t) => t.outbox())).toEqual([])
    await expect(tx((t) => t.pruneEvents(project, "2"))).rejects.toThrow("delivery_pending")
    await pool.query("UPDATE sc_events SET retry_at=now()-interval '1 minute'")
    const redelivered = await tx((t) => t.outbox())
    expect(redelivered).toHaveLength(batch.length)
    for (const old of batch)
      await expect(tx((t) => t.acknowledge(old))).rejects.toThrow("stale_delivery")
    for (const item of redelivered) await tx((t) => t.acknowledge(item))
    await tx((t) => t.pruneEvents(project, "2"))
    await expect(tx((t) => t.events(project, "member.1", s.cursor))).rejects.toThrow("cursor_expired")
    await pool.query("DELETE FROM sc_events WHERE seq=3")
    const next = list[0]?.id
    if (!next) throw Error("no_cursor")
    await expect(tx((t) => t.events(project, "member.1", next))).rejects.toThrow("event_gap")
  })
  it("authenticates the live socket, project pool, image and location", async () => {
    await expect(tx((t) => t.heartbeat(peer, inventory))).rejects.toThrow("node_unknown")
    await expect(tx((t) => t.claim({ fingerprint: peer.fingerprint } as NodePeer))).rejects.toThrow(
      "mtls_required",
    )
    await expect(
      tx((t) => t.configureProject({ ...policy, projectId: "other", trustDomain: "other" })),
    ).rejects.toThrow("pool_mismatch")
    await ready()
    await tx((t) => t.registerVolume({ ...volume, location: "elsewhere" }))
    await submit("volume_01", "volume")
    expect(await tx((t) => t.claim(peer))).toBeNull()
    await submit("simple_01")
    await tx((t) => t.heartbeat(peer, { ...inventory, images: [] }))
    expect(await tx((t) => t.claim(peer))).toBeNull()
  })
  it("refreshes placement without claims and publishes only changed reasons", async () => {
    const first = await submit()
    expect(first).toMatchObject({ reason: "no_available_nodes", revision: "1" })
    await tx((t) => t.registerVolume({ ...volume, location: "remote" }))
    const persistent = await submit("other_disk", volume.volumeId)
    await ready()
    await tx((t) => t.heartbeat(peer, { ...inventory, images: [] }))
    const startCursor = (await tx((t) => t.projection(project, "member"))).cursor
    expect(await tx((t) => t.sweep())).toBe(2)
    const batch = await tx((t) => t.events(project, "member", startCursor))
    expect(batch.map((e) => e.resourceId).sort()).toEqual([first.runId, persistent.runId].sort())
    expect(batch[1]?.previous).toBe(batch[0]?.id)
    const current = () => tx((t) => t.getRun(project, first.runId))
    expect(await current()).toMatchObject({ reason: "no_compatible_nodes", revision: "2" })
    await tx((t) => t.heartbeat(peer, inventory))
    const before = await tx((t) => t.projection(project, "member"))
    expect(await tx((t) => t.sweep())).toBe(1)
    expect(await tx((t) => t.sweep())).toBe(0)
    const changes = await tx((t) => t.events(project, "member", before.cursor))
    expect(changes).toMatchObject([{ entity: "run", resourceId: first.runId, revision: "3" }])
    expect(await current()).toEqual({ ...first, reason: "waiting_for_capacity", revision: "3" })
    expect(await submit()).toEqual(first)
    expect(await tx((t) => t.getRun(project, persistent.runId))).toMatchObject({
      reason: "no_compatible_nodes",
      revision: "2",
    })
    await pool.query("UPDATE sc_nodes SET seen_at=now()-interval '46 seconds'")
    expect((await submit("new_entry")).reason).toBe("no_available_nodes")
    await tx((t) => t.sweep())
    expect((await current()).reason).toBe("no_available_nodes")
  })

  it("considers every ready node even when the only claimant has the wrong architecture", async () => {
    await tx((t) => t.provisionNode({ ...node, arch: "amd64", fingerprint: peer.fingerprint }))
    await tx((t) => t.heartbeat(peer, inventory))
    const run = await submit()
    expect(run.reason).toBe("no_compatible_nodes")
    const second = await channel()
    try {
      await tx((t) =>
        t.provisionNode({ ...node, nodeId: "matching", fingerprint: second.peer.fingerprint }),
      )
      await tx((t) => t.heartbeat(second.peer, inventory))
      expect(await tx((t) => t.sweep())).toBe(1)
      expect(await tx((t) => t.claim(peer))).toBeNull()
      expect(await tx((t) => t.getRun(project, run.runId))).toEqual({
        ...run,
        revision: "2",
        reason: "waiting_for_capacity",
      })
      await tx((t) => t.drain(project, "matching"))
      expect(await tx((t) => t.sweep())).toBe(1)
      expect(await tx((t) => t.getRun(project, run.runId))).toEqual({ ...run, revision: "3" })
      await tx((t) => t.drain(project, node.nodeId))
      expect(await tx((t) => t.sweep())).toBe(1)
      expect(await tx((t) => t.getRun(project, run.runId))).toEqual({
        ...run,
        revision: "4",
        reason: "no_available_nodes",
      })
    } finally {
      await second.close()
    }
  })

  it("skips concurrent pool and project owners and retries on an ordinary sweep", async () => {
    const run = await submit()
    await ready()
    await tx(async (t) => {
      await t.heartbeat(peer, inventory)
      expect(await tx((worker) => worker.sweep())).toBe(0)
    })
    await tx(async (t) => {
      await t.pause(project, "admission", true, "locked_project")
      expect(await tx((worker) => worker.sweep())).toBe(0)
    })
    expect(await tx((t) => t.getRun(project, run.runId))).toEqual(run)
    await Promise.all([tx((t) => t.sweep()), tx((t) => t.sweep())])
    expect(await tx((t) => t.getRun(project, run.runId))).toMatchObject({
      revision: "2",
      reason: "admission_paused",
    })
  })

  it("separates pool saturation from project concurrency through cancellation and cleanup", async () => {
    await tx((t) => t.configureProject({ ...policy, maxConcurrent: 1 }))
    await tx((t) => t.provisionNode({ ...node, capacity: 1, fingerprint: peer.fingerprint }))
    await tx((t) => t.heartbeat(peer, inventory))
    const first = await submit()
    const grant = await start()
    const waiting = await submit("next_entry")
    expect(waiting.reason).toBe("project_concurrency")
    await tx((t) => t.configureProject({ ...policy, projectId: "second" }))
    const other = await tx((t) => t.submit({ ...actor, projectId: "second" }, "other_run", input))
    expect(other.reason).toBe("waiting_for_capacity")
    expect(await tx((t) => t.claim(peer))).toBeNull()
    await tx((t) => t.cancel(actor, "stop_run", first.runId))
    expect(await tx((t) => t.sweep())).toBe(0)
    await tx((t) => t.finish(peer, grant.attemptId, { ...completion, outcome: "canceled" }))
    expect(await tx((t) => t.sweep())).toBe(1)
    expect(await tx((t) => t.getRun(project, waiting.runId))).toMatchObject({
      reason: "waiting_for_capacity",
    })
    expect(await tx((t) => t.getRun("second", other.runId))).toEqual(other)
  })

  it("keeps policy and budget reasons ahead of capacity and clears them on recovery", async () => {
    await tx((t) => t.registerVolume(volume))
    const run = await submit("gated_run", volume.volumeId)
    const refresh = async () => {
      await tx((t) => t.sweep())
      return (await tx((t) => t.getRun(project, run.runId))).reason
    }
    await tx((t) => t.pause(project, "storage", true, "hold_disk"))
    expect(await refresh()).toBe("storage_paused")
    await tx((t) => t.pause(project, "storage", false, "resume_disk"))
    await tx((t) => t.pause(project, "admission", true, "hold_admission"))
    expect(await refresh()).toBe("admission_paused")
    await tx((t) => t.pause(project, "admission", false, "resume_admission"))
    await tx((t) => t.configureProject({ ...policy, hardLimitMicros: 6500 }))
    expect(await refresh()).toBe("budget_exceeded")
    await tx((t) => t.configureProject({ ...policy, hardLimitMicros: 6600 }))
    expect(await refresh()).toBe("no_available_nodes")
  })

  it("advances past unchanged rows and tied deadlines across pools with a one-run budget", async () => {
    await tx((t) => t.configureProject({ ...policy, projectId: "other", poolId: "elsewhere" }))
    const other = await tx((t) => t.submit({ ...actor, projectId: "other" }, "other_run", input))
    await submit("first_run")
    await submit("last_run")
    await pool.query(
      "UPDATE sc_runs SET deadline=date_trunc('second',now())+interval '5 minutes 0.000123 seconds'",
    )
    expect(await tx((t) => t.sweep(1))).toBe(0)
    await ready()
    for (let i = 0; i < 6; i++) expect(await tx((t) => t.sweep(1))).toBeLessThanOrEqual(1)
    const runs = await tx((t) => t.runs(project))
    expect(runs.map((r) => [r.reason, r.revision])).toEqual([
      ["waiting_for_capacity", "2"],
      ["waiting_for_capacity", "2"],
    ])
    expect(await tx((t) => t.getRun("other", other.runId))).toMatchObject({
      reason: "no_available_nodes",
      revision: "1",
    })
  })

  it("claims fairly, rejects pool-wide drain through a single project and returns only unconsumed grants", async () => {
    await ready()
    await tx((t) => t.configureProject({ ...policy, projectId: "second" }))
    await submit()
    await submit("another_1")
    await tx((t) => t.submit({ ...actor, projectId: "second" }, "second_1", input))
    const a = await claim(),
      b = await claim()
    expect([a.projectId, b.projectId]).toEqual([project, "second"])
    await expect(tx((t) => t.drain(project, node.nodeId))).rejects.toThrow("shared_pool")
    await tx((t) => t.abandon(peer, a.attemptId))
    const c = await claim()
    expect(c.runId).toBe(a.runId)
    expect(c.attemptId).not.toBe(a.attemptId)
    await expect(tx((t) => t.authorizeStart(peer, a.attemptId))).rejects.toThrow("invalid_lease")
  })
  it("delivers once under contention and waits for canceled work to finish before draining", async () => {
    await ready()
    const submitted = await submit()
    const a = await claim()
    expect(await tx((t) => t.orders(peer))).toMatchObject([{ action: "offer" }])
    const starts = await Promise.allSettled([
      tx((t) => t.authorizeStart(peer, a.attemptId)),
      tx((t) => t.authorizeStart(peer, a.attemptId)),
    ])
    expect(starts.filter((v) => v.status === "fulfilled")).toHaveLength(1)
    await tx((t) => t.started(peer, a.attemptId, "job"))
    expect(await tx((t) => t.renew(peer, a.attemptId))).toMatchObject({ accepted: true })
    await expect(tx((t) => t.drain(project, node.nodeId, "1"))).rejects.toThrow("revision_mismatch")
    const drained = await tx((t) => t.drain(project, node.nodeId))
    expect(drained).toMatchObject({ state: "draining", active: 1 })
    expect(await tx((t) => t.cancel(actor, "cancel_02", a.runId))).toMatchObject({
      state: "canceling",
      cleanup: false,
    })
    expect(await tx((t) => t.orders(peer))).toMatchObject([{ action: "stop" }])
    expect(await submit()).toEqual(submitted)
    await submit("another_2")
    expect(await tx((t) => t.claim(peer))).toBeNull()
    await pool.query("SELECT pg_sleep(1.51)")
    const result = await tx((t) => t.finish(peer, a.attemptId, { ...completion, outcome: "canceled" }))
    expect(result).toMatchObject({ accepted: true, value: { state: "canceled", cleanup: true } })
    expect(await tx((t) => t.nodes(project))).toMatchObject([{ active: 0, state: "draining" }])
    expect(await tx((t) => t.usage(project))).toMatchObject({ spentMicros: 165, reservedMicros: 6600 })
  })
  it("requires an independent storage fence, then rejects the old writer even after node return", async () => {
    await ready()
    await tx((t) => t.registerVolume(volume))
    await submit("volume_1", "volume")
    const g = await start()
    const generation = g.volumeGeneration
    if (!generation) throw Error("missing_generation")
    await tx((t) => t.publishVolume(peer, g.attemptId, generation, null, imageDigest))
    await expect(
      tx((t) => t.publishVolume(peer, g.attemptId, generation, null, imageDigest)),
    ).rejects.toThrow("fenced")
    await expect(tx((t) => t.finish(peer, g.attemptId, completion))).rejects.toThrow(
      "storage_proof_required",
    )
    await pool.query("UPDATE sc_attempts SET lease_until=now()-interval '1 second'")
    await tx((t) => t.sweep())
    expect(await tx((t) => t.getRun(project, g.runId))).toMatchObject({
      state: "recovery",
      cleanup: false,
    })
    expect(await tx((t) => t.finish(peer, g.attemptId, completion))).toMatchObject({ accepted: false })
    await expect(submit("volume_2", "volume")).rejects.toThrow("volume_busy")
    await expect(tx((t) => t.resolve(g.attemptId, completion))).rejects.toThrow("storage_proof_required")
    await tx((t) =>
      t.fence({
        ...volume,
        attemptId: g.attemptId,
        generation,
        receipt: "fence",
        method: "storage_revoked",
      }),
    )
    await tx((t) => t.resolve(g.attemptId, completion))
    expect(await tx((t) => t.heartbeat(peer, inventory))).toBe("quarantined")
    await tx((t) => t.rejoin(node.nodeId, "inventory_checked"))
    await submit("volume_2", "volume")
    const next = await start()
    expect(next.head).toBe(imageDigest)
    expect(next.volumeGeneration).not.toBe(generation)
    await expect(
      tx((t) => t.publishVolume(peer, g.attemptId, generation, imageDigest, imageDigest)),
    ).rejects.toThrow("fenced")
    expect((await pool.query("SELECT FROM sc_history WHERE action='stale_finish'")).rowCount).toBe(1)
  })
  it("freezes on restore, never reissues lost start replies and keeps unknown duration separate", async () => {
    await ready()
    await submit()
    const a = await claim()
    await tx((t) => t.authorizeStart(peer, a.attemptId))
    await tx((t) => t.freeze("pool", true, "restored"))
    await expect(tx((t) => t.freeze("pool", false, "verified"))).rejects.toThrow(
      "reconciliation_required",
    )
    await expect(tx((t) => t.authorizeStart(peer, a.attemptId))).rejects.toThrow("invalid_lease")
    await tx((t) => t.resolve(a.attemptId, { ...completion, outcome: "interrupted", durationMs: null }))
    expect(await tx((t) => t.usage(project))).toMatchObject({
      spentMicros: 0,
      unknown: 1,
      reservedMicros: 6600,
    })
    await tx((t) => t.freeze("pool", false, "verified"))
    await tx((t) => t.reverseUsage(project, `wall_${a.runId}`, "reverse_duration", "no_charge"))
    expect(await tx((t) => t.usage(project))).toMatchObject({
      spentMicros: 0,
      unknown: 0,
      reservedMicros: 0,
    })
  })
  it("rejects incomplete shared review and isolates weak nodes even with a valid approval", async () => {
    const shared = {
      ...policy,
      projectId: "shared",
      poolId: "shared_pool",
      isolation: "hardware" as const,
    }
    await tx((t) => t.configureProject(shared))
    const enqueue = () => tx((t) => t.submit({ ...actor, projectId: "shared" }, "shared_key", input))
    await expect(enqueue()).rejects.toThrow("shared_unverified")
    await tx((t) => t.review("shared", approval))
    await tx((t) => t.pause("shared", "capacity", true, "test_stop"))
    await expect(enqueue()).rejects.toThrow("admission_paused")
    await tx((t) => t.pause("shared", "capacity", false, "test_resume"))
    await enqueue()
    await tx((t) => t.provisionNode({ ...node, poolId: "shared_pool", fingerprint: peer.fingerprint }))
    await tx((t) => t.heartbeat(peer, inventory))
    expect(await tx((t) => t.claim(peer))).toBeNull()
  })
  it("treats pre-restore queue data as uncertain until independent reconciliation", async () => {
    await ready()
    await tx((t) => t.registerVolume(volume))
    const queued = await submit("restore_1", "volume")
    const other = await submit("restore_2")
    await tx((t) => t.freeze("pool", true, "restore"))
    await expect(tx((t) => t.freeze("pool", false, "unresolved"))).rejects.toThrow(
      "reconciliation_required",
    )
    await expect(submit("restore_3")).rejects.toThrow("pool_frozen")
    await expect(
      tx((t) =>
        t.reconcileRestore(project, queued.runId, {
          result: "never_started",
          inventoryReceipt: "empty",
        }),
      ),
    ).rejects.toThrow("storage_proof_required")
    const requeued = await tx((t) =>
      t.reconcileRestore(project, queued.runId, {
        result: "never_started",
        inventoryReceipt: "empty",
        storage: { receipt: "offline", revokedThrough: "93" },
      }),
    )
    expect(requeued.state).toBe("queued")
    const interrupted = await tx((t) =>
      t.reconcileRestore(project, other.runId, {
        result: "interrupted",
        inventoryReceipt: "partial",
        cleanupReceipt: "cleaned",
      }),
    )
    expect(interrupted).toMatchObject({ cleanup: true, state: "interrupted" })
    await tx((t) => t.freeze("pool", false, "checked"))
    await expect(tx((t) => t.rejoin("node", "review"))).rejects.toThrow("reconciliation_required")
    await tx((t) => t.heartbeat(peer, inventory))
    await tx((t) => t.rejoin("node", "review"))
    expect(await claim()).toMatchObject({ runId: queued.runId, volumeGeneration: "95" })
  })
  async function startShared(persistent = false) {
    await tx((t) =>
      t.configureProject({
        ...policy,
        projectId: "shared",
        poolId: "hardware_pool",
        isolation: "hardware",
      }),
    )
    await tx((t) => t.review("shared", approval))
    await tx((t) =>
      t.provisionNode({
        ...node,
        poolId: "hardware_pool",
        fingerprint: peer.fingerprint,
        hardware: {
          validUntil: approval.validUntil,
          hardwareIsolation: "vm",
          patchedHost: "maintenance",
          verifiedBoot: "boot",
          disposableKeys: "keys",
          vmDestruction: "cleanup",
          hardQuota: "quota",
          denyByDefault: "deny",
        },
      }),
    )
    await tx((t) => t.heartbeat(peer, { ...inventory, runtime: "hardware" }))
    if (persistent) await tx((t) => t.registerVolume({ ...volume, projectId: "shared" }))
    await tx((t) =>
      t.submit({ ...actor, projectId: "shared" }, "shared_op", {
        ...input,
        ...(persistent && { volumeId: volume.volumeId }),
      }),
    )
    return start()
  }
  it.each(["covered", "equal", "short", "different domain", "revoked"])(
    "uses the current shared review through the start grant deadline (%s)",
    async (scenario) => {
      const a = await startShared(true)
      const offset = scenario === "short" ? -1 : scenario === "equal" ? 0 : 1
      const review = {
        ...approval,
        validUntil: new Date(Date.parse(a.stopAt) + offset).toISOString(),
        ...(scenario === "different domain" && { failureDomains: ["zone_b", "zone_c"] }),
      }
      await tx((t) => t.review("shared", scenario === "revoked" ? null : review))
      const [order] = await tx((t) => t.orders(peer))
      const allowed = scenario === "covered"
      const renewal = await tx((t) => t.renew(peer, a.attemptId))
      expect.soft(order?.action).toBe(allowed ? "observe" : "stop")
      expect.soft(renewal.accepted).toBe(allowed)
      const [after] = await tx((t) => t.orders(peer))
      if (!allowed) expect.soft(after?.leaseUntil).toEqual(order?.leaseUntil)
      const generation = a.volumeGeneration
      if (!generation) throw Error("missing_generation")
      const publish = tx((t) => t.publishVolume(peer, a.attemptId, generation, null, imageDigest))
      if (allowed) await expect(publish).resolves.toBeDefined()
      else {
        await expect(publish).rejects.toThrow("fenced")
        expect((await tx((t) => t.usage("shared"))).reservedMicros).toBeGreaterThan(0)
      }
    },
  )
  it("never reuses shared capacity based solely on a node claiming destruction", async () => {
    const a = await startShared()
    const proof = { ...completion, destructionReceipt: "independent" }
    await expect(tx((t) => t.finish(peer, a.attemptId, proof))).rejects.toThrow(
      "destruction_proof_required",
    )
    await tx((t) => t.attestDestruction(a.attemptId, "independent"))
    expect(await tx((t) => t.renew(peer, a.attemptId))).toMatchObject({ accepted: false })
    expect(await tx((t) => t.finish(peer, a.attemptId, proof))).toMatchObject({ accepted: true })
  })
  it("settles a racing cancellation without handing an expired offer to a replacement", async () => {
    await ready()
    const run = await submit()
    const a = await claim()
    await tx((t) => t.cancel(actor, "cancel01", run.runId))
    await expect(tx((t) => t.authorizeStart(peer, a.attemptId))).rejects.toThrow("invalid_lease")
    await pool.query("UPDATE sc_attempts SET lease_until=now()-interval '1 second'")
    await Promise.all([tx((t) => t.sweep()), tx((t) => t.sweep())])
    expect(await tx((t) => t.getRun(project, a.runId))).toMatchObject({
      state: "canceled",
      cleanup: true,
    })
    expect(await tx((t) => t.usage(project))).toMatchObject({ spentMicros: 0, reservedMicros: 0 })
    expect(await tx((t) => t.claim(peer))).toBeNull()
  })
  it("quarantines missing attempts and prevents heartbeat from resetting drain or recovery", async () => {
    await ready()
    await submit()
    const g = await start()
    expect(
      await tx((t) => t.heartbeat(peer, { ...inventory, attempts: [{ attemptId: g.attemptId }] })),
    ).toBe("ready")
    expect(await tx((t) => t.heartbeat(peer, inventory))).toBe("quarantined")
    await tx((t) => t.sweep())
    expect(await tx((t) => t.getRun(project, g.runId))).toMatchObject({
      state: "recovery",
      cleanup: false,
    })
    expect(await tx((t) => t.renew(peer, g.attemptId))).toMatchObject({ accepted: false })
    await expect(tx((t) => t.rejoin(node.nodeId, "unsafe"))).rejects.toThrow("reconciliation_required")
  })
  it("settles a short process in its observed window even when the start ack arrives later", async () => {
    await ready()
    const run = await submit()
    const { attemptId } = await claim()
    await tx((t) => t.authorizeStart(peer, attemptId))
    const {
      rows: [a],
    } = await pool.query<{ intent_at: Date }>(
      "SELECT intent_at,pg_sleep(0.04) FROM sc_attempts WHERE attempt_id=$1",
      [attemptId],
    )
    if (!a) throw Error("missing intent")
    const executionStartedAt = new Date(+a.intent_at + 1).toISOString()
    const ack = await tx((t) => t.started(peer, attemptId, "delayed"))
    if (!ack.accepted || !ack.value.startedAt) throw Error("missing start")
    expect(ack.value).not.toHaveProperty("supportsExecutionStart")
    const split = ack.value.startedAt
    const report = await tx((t) =>
      t.finish(peer, attemptId, {
        ...completion,
        executionStartedAt,
        durationMs: 20,
        cleanupMs: 1,
      }),
    )
    if (!report.accepted || !report.value.finishedAt) throw Error("missing finish")
    expect(report.value).toMatchObject({ startedAt: split, cleanup: true })
    expect(report.value).not.toHaveProperty("executionStartedAt")
    const to = new Date(Date.parse(report.value.finishedAt) + 10).toISOString()
    const entries = await tx((t) => t.ledger(project, run.createdAt, to))
    expect(entries.find((e) => e.meter === "wait_ms")).toMatchObject({
      rule: "allocation-v1",
      endAt: split,
    })
    for (const meter of ["run_ms", "vcpu_ms", "mib_ms"])
      expect(entries.find((e) => e.meter === meter)).toMatchObject({
        rule: "execution-v2",
        startAt: executionStartedAt,
        endAt: new Date(+a.intent_at + 21).toISOString(),
      })
    expect(await tx((t) => t.costs(project, run.createdAt, split))).toMatchObject({
      units: { run_ms: 20, vcpu_ms: 20, mib_ms: 5120 },
      confirmedMicros: 3,
    })
    expect(await tx((t) => t.costs(project, split, to))).toMatchObject({ confirmedMicros: 0 })
  })
  it.each(["early", "late", "overshoot"])(
    "holds an inconsistent worker clock (%s) without losing cleanup",
    async (why) => {
      await ready()
      const r = await submit()
      const { attemptId } = await start()
      const {
        rows: [clock],
      } = await pool.query<{ intent_at: Date; started_at: Date }>(
        "SELECT a.intent_at,r.started_at FROM sc_runs r JOIN sc_attempts a USING(attempt_id) WHERE a.attempt_id=$1",
        [attemptId],
      )
      if (!clock) throw Error("missing clock")
      const observed =
        why === "early"
          ? +clock.intent_at - 1
          : why === "late"
            ? +clock.started_at + 1
            : +clock.intent_at
      const receipt = {
        ...completion,
        durationMs: why === "overshoot" ? 30000 : 0,
        executionStartedAt: new Date(observed).toISOString(),
        cleanupMs: 1,
      }
      const hold = (await tx((t) => t.usage(project))).reservedMicros
      expect(hold).toBeGreaterThan(0)
      expect(await tx((t) => t.finish(peer, attemptId, receipt))).toMatchObject({
        accepted: true,
        value: { cleanup: true, reason: "unknown_duration" },
      })
      expect(
        (await pool.query("SELECT completion FROM sc_attempts WHERE attempt_id=$1", [attemptId])).rows[0]
          .completion,
      ).toEqual(receipt)
      expect(await tx((t) => t.usage(project))).toMatchObject({
        spentMicros: 0,
        reservedMicros: hold,
        unknown: 1,
      })
      const proof = {
        startedAt: clock.intent_at.toISOString(),
        durationMs: 0,
        evidence: "verified_clock",
      }
      expect(await tx((t) => t.resolveDuration(project, r.runId, proof))).toMatchObject({
        rule: "execution-v2",
        units: 0,
        corrects: `wall_${r.runId}`,
      })
      expect(await tx((t) => t.usage(project))).toMatchObject({
        spentMicros: 0,
        reservedMicros: 0,
        unknown: 0,
      })
    },
  )
  it("holds legacy time that would be booked beyond cleanup", async () => {
    await ready()
    const run = await submit()
    const { attemptId } = await start()
    const hold = (await tx((t) => t.usage(project))).reservedMicros
    expect(
      await tx((t) => t.finish(peer, attemptId, { ...completion, durationMs: 30000 })),
    ).toMatchObject({
      accepted: true,
      value: { cleanup: true, reason: "unknown_duration" },
    })
    expect(await tx((t) => t.usage(project))).toMatchObject({
      reservedMicros: hold,
      spentMicros: 0,
      unknown: 1,
    })
    await expect(
      scheduler.snapshot((t) =>
        t.durationQuote(project, run.runId, {
          startedAt: new Date(Date.parse(run.createdAt) - 1).toISOString(),
          durationMs: 1,
        }),
      ),
    ).rejects.toThrow("duration_mismatch")
  })
  it("releases an unknown runtime hold only once at its admission rates", async () => {
    await ready()
    const run = await submit()
    const g = await start()
    await tx((t) =>
      t.finish(peer, g.attemptId, {
        ...completion,
        outcome: "interrupted",
        durationMs: null,
        cleanupMs: 1,
      }),
    )
    await tx((t) => t.configureProject({ ...policy, cpuSecondMicros: 99999 }))
    await pool.query("UPDATE sc_runs SET finished_at=created_at+interval '10 seconds' WHERE run_id=$1", [
      run.runId,
    ])
    const startedAt = (await tx((t) => t.getRun(project, run.runId))).startedAt
    if (!startedAt) throw Error("missing start")
    const proof = { durationMs: 1500, startedAt, evidence: "journal_readback" }
    expect(await scheduler.snapshot((t) => t.durationQuote(project, run.runId, proof))).toEqual({
      releaseMicros: 6600,
      cpuMicros: 150,
      memoryMicros: 15,
      computeMicros: 165,
    })
    const correct = () => tx((t) => t.resolveDuration(project, run.runId, proof))
    const [a, b] = await Promise.all([correct(), correct()])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ units: 1500, corrects: `wall_${run.runId}` })
    expect(await tx((t) => t.usage(project))).toMatchObject({
      reservedMicros: 0,
      spentMicros: 165,
      unknown: 0,
    })
    await expect(
      tx((t) => t.resolveDuration(project, run.runId, { ...proof, durationMs: 1600 })),
    ).rejects.toThrow("usage_conflict")
  })
  it("keeps measured execution separate from verified slot and setup costs", async () => {
    await ready()
    const run = await submit()
    const grant = await start()
    // Put all three clocks in the past for a completed 30-second legacy run.
    await pool.query(
      `WITH shift AS (
      UPDATE sc_attempts SET intent_at=intent_at-interval '31s' WHERE attempt_id=$1 RETURNING run_id)
      UPDATE sc_runs SET created_at=created_at-interval '31s',started_at=started_at-interval '31s'
      FROM shift WHERE sc_runs.run_id=shift.run_id`,
      [grant.attemptId],
    )
    await tx((t) =>
      t.finish(peer, grant.attemptId, { ...completion, durationMs: 30_000, cleanupMs: 1_000 }),
    )
    const from = new Date(Date.parse(run.createdAt) - 60_000).toISOString()
    const to = new Date(Date.parse(run.createdAt) + 60_000).toISOString()
    const totals = () => tx((t) => t.costs(project, from, to))
    expect(await totals()).toMatchObject({
      units: { run_ms: 30_000, cleanup_ms: 1_000, vcpu_ms: 30_000, mib_ms: 7_680_000 },
      byMeter: { run_ms: 0, cleanup_ms: 0, vcpu_ms: 3_000, mib_ms: 300 },
      confirmedMicros: 3_300,
    })
    const external: Measurement = {
      entryId: "overhead",
      runId: run.runId,
      attemptId: grant.attemptId,
      resourceId: "test_slot",
      meter: "setup_cleanup_ms",
      rule: "provider_v1",
      evidence: "overhead_receipt",
      startAt: run.createdAt,
      endAt: new Date(Date.parse(run.createdAt) + 34_000).toISOString(),
      units: 4_000,
      micros: 440,
      disposition: "confirmed",
    }
    await tx((t) => t.recordUsage(project, external))
    await tx((t) => t.recordUsage(project, external))
    await tx((t) =>
      t.recordUsage(project, {
        ...external,
        meter: "allocated_slot_ms",
        entryId: "allocated",
        evidence: "capacity_receipt",
        units: 34_000,
        micros: 500,
      }),
    )
    expect(await totals()).toMatchObject({
      byMeter: { setup_cleanup_ms: 440, allocated_slot_ms: 500 },
      confirmedMicros: 4_240,
    })
    expect(await tx((t) => t.usage(project))).toMatchObject({ spentMicros: 4_240 })
  })
  it("deduplicates source and dimension, accounts for late correction and preserves evidence", async () => {
    const m: Measurement = {
      entryId: "sample",
      resourceId: "disk",
      meter: "replica_byte_ms",
      rule: "r1",
      units: 25,
      micros: 100000,
      startAt: "2025-01-01T00:00:00Z",
      endAt: "2025-01-03T00:00:00Z",
      evidence: "invoice",
      disposition: "confirmed",
    }
    const first = await tx((t) => t.recordUsage(project, m))
    expect(await tx((t) => t.recordUsage(project, { ...m, entryId: "duplicate" }))).toEqual(first)
    await expect(
      tx((t) => t.recordUsage(project, { ...m, entryId: "duplicate", resourceId: "another" })),
    ).rejects.toThrow("usage_conflict")
    await expect(tx((t) => t.recordUsage(project, { ...m, micros: 2 }))).rejects.toThrow(
      "usage_conflict",
    )
    await expect(submit()).rejects.toThrow("budget_exceeded")
    const reverse = () => tx((t) => t.reverseUsage(project, m.entryId, "reversal", "adjustment"))
    expect(await reverse()).toEqual(await reverse())
    await tx((t) =>
      t.recordUsage(project, { ...m, entryId: "corrected", corrects: m.entryId, micros: 9 }),
    )
    const firstDay = await tx((t) => t.costs(project, m.startAt, "2025-01-02T00:00:00Z"))
    expect(firstDay).toMatchObject({ confirmedMicros: 4, reversals: ["reversal"] })
    expect(firstDay.late).toHaveLength(3)
    expect(await tx((t) => t.usage(project))).toMatchObject({ spentMicros: 9, blocked: false })
  })
  it("installs the ordered ledger index over a populated v2 store and refuses a gap", async () => {
    const db = await pool.connect()
    try {
      await db.query("BEGIN")
      await db.query("DROP INDEX sc_ledger_order; DELETE FROM sc_schema WHERE version=3")
      await db.query(
        `INSERT INTO sc_usage(project_id,entry_id,resource_id,meter,rule,evidence,
        fingerprint,dimension,start_at,end_at,units,micros,disposition)
        VALUES($1,'preserved','disk','object_requests','v1','backup','fp','dim',now(),now(),2,5,'confirmed')`,
        [project],
      )
      await installScheduler(db)
      await installScheduler(db)
      const { rows } = await db.query(
        "SELECT entry_id,to_regclass('sc_ledger_order')::text AS index FROM sc_usage WHERE project_id=$1",
        [project],
      )
      expect(rows).toEqual([{ entry_id: "preserved", index: "sc_ledger_order" }])
      await db.query("DELETE FROM sc_schema WHERE version=2")
      await expect(installScheduler(db)).rejects.toMatchObject({ code: "unsupported_scheduler_schema" })
    } finally {
      await db.query("ROLLBACK")
      db.release()
    }
  })

  describe("ledger pages", () => {
    const a = "2025-01-01T00:00:00Z",
      b = "2025-01-02T00:00:00Z",
      c = "2025-01-03T00:00:00Z"
    const sample: Measurement = {
      entryId: "original",
      resourceId: "disk",
      meter: "replica_byte_ms",
      rule: "r1",
      units: 25,
      micros: 100,
      startAt: a,
      endAt: c,
      evidence: "invoice",
      disposition: "confirmed",
    }
    it("matches the ledger and costs across pages and adjacent settlement windows", async () => {
      await tx(async (t) => {
        await t.recordUsage(project, sample)
        await t.recordUsage(project, { ...sample, entryId: "first", endAt: b, micros: 3 })
        await t.recordUsage(project, { ...sample, entryId: "second", startAt: b, micros: 7 })
        await t.reverseUsage(project, sample.entryId, "reversal", "adjustment")
        await t.recordUsage(project, {
          ...sample,
          entryId: "corrected",
          corrects: sample.entryId,
          micros: 9,
        })
        await t.recordUsage(project, {
          ...sample,
          entryId: "pending",
          resourceId: "other_disk",
          disposition: "unknown",
          units: null,
          micros: null,
        })
      })
      const read = async (from: string, to: string, count: number) => {
        const entries: Entry[] = []
        let cursor: string | undefined
        for (let offset = 0; offset < count; offset += 2) {
          if (offset) expect(cursor).toBeTypeOf("string")
          const page = await tx((t) => t.ledgerPage(project, from, to, 2, cursor))
          expect(page.items).toHaveLength(Math.min(2, count - offset))
          entries.push(...page.items)
          cursor = page.nextCursor
        }
        expect(cursor).toBeUndefined()
        expect(entries).toEqual(await tx((t) => t.ledger(project, from, to)))
        const totals = await tx((t) => t.costs(project, from, to))
        expect(costWindow(entries, from, to, 0)).toEqual(totals)
        expect(totals).toMatchObject({ reversals: ["reversal"], unknown: ["pending"] })
        return totals
      }
      const first = await read(a, b, 5)
      const second = await read(b, c, 5)
      const both = await read(a, c, 6)
      expect(first).toMatchObject({ confirmedMicros: 7, units: { replica_byte_ms: 37 } })
      expect(second).toMatchObject({ confirmedMicros: 12, units: { replica_byte_ms: 38 } })
      expect(both.confirmedMicros).toBe(first.confirmedMicros + second.confirmedMicros)
      expect(both.units).toEqual({ replica_byte_ms: 75 })
    })
    it("reads one snapshot across late reversals, fetch batches and settlement pages", async () => {
      await tx((t) => t.recordUsage(project, sample))
      await pool.query(
        `INSERT INTO sc_usage(project_id,entry_id,resource_id,meter,rule,evidence,
        fingerprint,dimension,start_at,end_at,units,micros,disposition)
        SELECT $1,'item-'||n,'disk-'||n,'replica_byte_ms','r1','test',
        'fingerprint-'||n,'dimension-'||n,$2,$3,3865470566400001,0,'confirmed'
        FROM generate_series(1,512) n`,
        [project, a, c],
      )
      await scheduler.snapshot(async (read) => {
        const before = await read.ledgerRevision(project, a, c, "owner")
        await tx((t) => t.reverseUsage(project, sample.entryId, "undo", "review"))
        const observed = await read.settlement(project, a, b, c)
        expect(observed.entries).toHaveLength(513)
        expect((await read.costs(project, a, c)).confirmedMicros).toBe(100)
        expect(await read.ledgerRevision(project, a, c, "owner")).toBe(before)
        await scheduler.snapshot(async (fresh) => {
          const entries = (await fresh.settlement(project, a, b, c)).entries
          expect(entries).toHaveLength(514)
          expect(entries.at(-1)?.reverses).toBe(sample.entryId)
          const totals = await fresh.costs(project, a, c)
          expect(totals).toEqual(costWindow(entries, a, c, 0))
          expect(totals.confirmedMicros).toBe(0)
          const quantity = 3865470566400001n
          const first = await fresh.costs(project, a, b)
          const second = await fresh.costs(project, b, c)
          expect(totals.units.replica_byte_ms).toBe(String(512n * quantity))
          expect(first.units.replica_byte_ms).toBe(String(512n * (quantity / 2n)))
          expect(second.units.replica_byte_ms).toBe(String(512n * (quantity / 2n + 1n)))
          expect(await fresh.ledgerRevision(project, a, c, "owner")).not.toBe(before)
        })
      })
    })
    it("accepts limits from 1 to 200 and expires missing or out-of-window cursors", async () => {
      const first = await tx((t) => t.recordUsage(project, { ...sample, endAt: b }))
      const second = await tx((t) =>
        t.recordUsage(project, { ...sample, entryId: "second", startAt: b }),
      )
      const page = await tx((t) => t.ledgerPage(project, a, c, 1))
      expect(page.items).toEqual([first])
      expect(page.nextCursor).toBeTypeOf("string")
      expect(await tx((t) => t.ledgerPage(project, a, c, 200))).toEqual({ items: [first, second] })
      for (const limit of [0, 201, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(tx((t) => t.ledgerPage(project, a, c, limit))).rejects.toMatchObject({
          status: 400,
          code: "invalid_limit",
        })
      }
      const expired = { status: 410, code: "cursor_expired" }
      await expect(tx((t) => t.ledgerPage(project, a, c, 1, "missing"))).rejects.toMatchObject(expired)
      await expect(tx((t) => t.ledgerPage(project, b, c, 1, page.nextCursor))).rejects.toMatchObject(
        expired,
      )
    })
  })
})
