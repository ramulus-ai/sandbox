// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

export const permissions = ["runs:read", "runs:submit", "runs:cancel", "usage:read"]
export const image = `sha256:${"1".repeat(64)}`
export const targets = ["alpha", "bravo"].map((projectId) => ({
  organizationId: `org_${projectId}`,
  projectId,
  capacity: 1,
  image,
  tokenFile: `${projectId}.key`,
}))

export async function workloadFixture(
  dir,
  connectionString,
  { arch = "arm64", digest = image, prefix = "", disposable } = {},
) {
  const projects = targets.map((p) => ({ ...p, image: digest }))
  const { queueDatabase, getRequestListener } = await import("../apps/control-plane/test/queue-load.ts")
  const { Scheduler, SchedulerTx } = await import("../packages/control/src/index.ts")
  const { createApp, provision, transaction } = await import("../apps/control-plane/src/index.ts")
  const { provisionNode } = await import("../apps/control-plane/src/provision.ts")
  const { fixtureProvider, issuer, login, origin } = await import(
    "../apps/control-plane/test/identity.ts"
  )
  const { identities, withNode } = await import("../apps/control-plane/test/recovery-node.ts")
  const { pool, close } = disposable ?? (await queueDatabase(connectionString))

  try {
    const tls = []
    for (let i = 0; i < 3; i++) {
      const root = join(dir, `peer${i}`)
      await mkdir(root)
      tls.push(await identities(root))
    }
    await transaction(pool, async (db) => {
      const tx = new SchedulerTx(db)
      for (const p of projects)
        await provision(db, tx, {
          organizationId: p.organizationId,
          organizationName: p.organizationId,
          issuer,
          ownerSubject: "owner",
          projectId: p.projectId,
          projectName: p.projectId,
          policy: {
            trustDomain: "synthetic",
            poolId: p.projectId,
            arch,
            imageDigest: digest,
            maxConcurrent: p.capacity,
            maxQueued: 10,
            softLimitMicros: 100000,
            hardLimitMicros: 200000,
            cpuSecondMicros: 1,
            gibSecondMicros: 1,
          },
        })
      for (const [i, identity] of tls.entries()) {
        const projectId = targets[i % 2].projectId
        await provisionNode(db, tx, {
          projectId,
          node: {
            nodeId: `${prefix}worker${i}`,
            poolId: projectId,
            arch,
            location: "disk",
            failureDomain: "local",
            fingerprint: identity.fingerprint,
            capacity: 1,
            cpus: 1,
            memoryMB: 512,
            images: [digest],
          },
        })
      }
    })
    const provider = fixtureProvider()
    const opts = { pool, queue: (db) => new SchedulerTx(db) }
    const owner = await createApp({ ...opts, origin, identity: provider.identity })
    const headers = await login(owner, provider)
    const credentials = []
    for (const p of targets) {
      const response = await owner.request(`${origin}/v2/projects/${p.projectId}/service-accounts`, {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": randomUUID(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Rehearsal", permissions, volumeIds: [], ttlSeconds: 600 }),
      })
      assert.equal(response.status, 201)
      const { token } = await response.json()
      credentials.push(token)
      await writeFile(join(dir, p.tokenFile), token, { mode: 0o600 })
    }

    return {
      pool,
      close,
      Scheduler,
      withNode,
      getRequestListener,
      createApp,
      tls,
      credentials,
      opts,
      projects,
    }
  } catch (error) {
    await close()
    throw error
  }
}
