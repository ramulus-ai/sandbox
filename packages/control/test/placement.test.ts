// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest"
import { queuedReason } from "../src/postgres/placement.ts"
import type { Project } from "../src/postgres/records.ts"
import { approval, inventory, node, policy } from "./fixtures.ts"

const now = new Date("2026-04-12T00:00:00Z")
const p: Project = {
  project_id: policy.projectId,
  pool_id: policy.poolId,
  policy,
  approval: null,
  paused: [],
  spent: "0",
  reserved: "6600",
  revision: "1",
  frozen: false,
}
const ready = {
  pool_id: node.poolId,
  profile: node,
  inventory,
  state: "ready" as const,
  seen_at: now,
}
const demand = {
  volume_id: "volume",
  location: node.location,
  cpus: 1,
  memory_mb: 256,
  timeout_seconds: 60,
}

describe("queue placement", () => {
  it("ignores unavailable nodes and nodes outside the pool", () => {
    expect(
      queuedReason(
        p,
        demand,
        0,
        [
          { ...ready, seen_at: new Date(+now - 45000) },
          { ...ready, seen_at: null },
          { ...ready, inventory: null },
          { ...ready, pool_id: "other" },
          { ...ready, state: "draining" },
          { ...ready, state: "quarantined" },
          { ...ready, state: "offline" },
        ],
        now,
      ),
    ).toBe("no_available_nodes")
  })

  it("requires an individual match for the whole allocation and storage binding", () => {
    const incompatible = [
      { ...ready, profile: { ...node, arch: "amd64" as const } },
      { ...ready, profile: { ...node, images: [] } },
      { ...ready, inventory: { ...inventory, images: [] } },
      { ...ready, inventory: { ...inventory, hardQuota: false } },
      { ...ready, inventory: { ...inventory, defaultDeny: false } },
      { ...ready, inventory: { ...inventory, storage: false } },
      { ...ready, profile: { ...node, location: "other" } },
      { ...ready, profile: { ...node, memoryMB: 128 } },
    ]
    expect(queuedReason(p, demand, 0, incompatible, now)).toBe("no_compatible_nodes")
    expect(queuedReason(p, { ...demand, cpus: 5 }, 0, [ready], now)).toBe("no_compatible_nodes")
    expect(queuedReason(p, demand, 0, [...incompatible, ready], now)).toBe("waiting_for_capacity")
    expect(queuedReason(p, demand, 0, [ready, ...incompatible], now)).toBe("waiting_for_capacity")
  })

  it("requires hardware evidence for the entire run and honors a revoked review", () => {
    const shared = { ...p, policy: { ...policy, isolation: "hardware" as const }, approval }
    const hardware = {
      validUntil: new Date(+now + 60000).toISOString(),
      hardwareIsolation: "vm",
      patchedHost: "patch",
      verifiedBoot: "boot",
      disposableKeys: "keys",
      vmDestruction: "destroy",
      hardQuota: "limit",
      denyByDefault: "deny",
    }
    const vm = {
      ...ready,
      profile: { ...node, hardware },
      inventory: { ...inventory, runtime: "hardware" as const },
    }
    expect(queuedReason(shared, demand, 0, [vm], now)).toBe("no_compatible_nodes")
    expect(queuedReason(shared, { ...demand, timeout_seconds: 59 }, 0, [vm], now)).toBe(
      "waiting_for_capacity",
    )
    expect(queuedReason({ ...shared, approval: null }, demand, 0, [], now)).toBe("shared_unverified")
  })
})
