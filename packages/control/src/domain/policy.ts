// SPDX-License-Identifier: AGPL-3.0-only

import {
  type Allocation,
  type Gate,
  type HardwareEvidence,
  type Inventory,
  type NodeProfile,
  type ProjectPolicy,
  type RunInput,
  requireState,
  type SharedApproval,
} from "./model.ts"

export const leaseSeconds = 30
export const heartbeatSeconds = 45

export function allocation(policy: ProjectPolicy, input: RunInput): Allocation {
  const cpus = input.cpus ?? 1
  const memoryMB = input.memoryMB ?? Math.min(256, policy.maxMemoryMB ?? 512)
  const timeoutSeconds = input.timeoutSeconds ?? Math.min(60, policy.maxTimeoutSeconds ?? 300)
  requireState(
    cpus <= (policy.maxCpus ?? 1) &&
      memoryMB <= (policy.maxMemoryMB ?? 512) &&
      timeoutSeconds <= (policy.maxTimeoutSeconds ?? 300),
    422,
    "resource_limit",
  )
  return { cpus, memoryMB, timeoutSeconds }
}

function hasEvidence(values: unknown[]) {
  return values.every((v) => typeof v === "string" && v.trim().length > 0)
}

// Evidence references are supplied only by the platform review path. A node's
// self-reported capabilities can narrow eligibility, never confer approval.
export function hardwareReady(hardware: HardwareEvidence | undefined, now: number): boolean {
  return (
    !!hardware &&
    Date.parse(hardware.validUntil) > now &&
    hasEvidence([
      hardware.hardwareIsolation,
      hardware.patchedHost,
      hardware.verifiedBoot,
      hardware.disposableKeys,
      hardware.vmDestruction,
      hardware.hardQuota,
      hardware.denyByDefault,
    ])
  )
}

export function admission(
  policy: ProjectPolicy,
  paused: Gate[],
  approval: SharedApproval | null,
  now: number,
) {
  requireState(
    !paused.includes("admission") &&
      !paused.includes("capacity") &&
      !paused.includes("isolation") &&
      !paused.includes("recovery"),
    503,
    "admission_paused",
  )
  if (policy.isolation === "dedicated" || policy.isolation === undefined) return
  requireState(
    policy.isolation === "hardware" &&
      paused.length === 0 &&
      approval &&
      approval.unresolvedBlockers === 0 &&
      approval.imageDigest === policy.imageDigest &&
      Date.parse(approval.validUntil) > now &&
      new Set(approval.failureDomains).size >= 2 &&
      new Set(approval.settlementWindows).size === 2 &&
      hasEvidence([
        approval.isolationReview,
        approval.storageReview,
        approval.networkReview,
        approval.previewReview,
        approval.cacheReview,
        approval.imageProvenance,
        approval.keyRevocation,
        approval.capacityDrill,
        approval.failoverDrill,
        approval.restoreDrill,
        approval.signedOffBy,
        ...approval.failureDomains,
        ...approval.settlementWindows,
      ]),
    503,
    "shared_unverified",
  )
}

export function eligible(
  policy: ProjectPolicy,
  node: NodeProfile,
  inventory: Inventory | Omit<Inventory, "attempts">,
  approval: SharedApproval | null,
  until: number,
) {
  return (
    policy.poolId === node.poolId &&
    node.arch === policy.arch &&
    node.images.includes(policy.imageDigest) &&
    inventory.images.includes(policy.imageDigest) &&
    inventory.hardQuota === true &&
    inventory.defaultDeny === true &&
    ((policy.isolation ?? "dedicated") === "dedicated"
      ? inventory.runtime === "dedicated"
      : inventory.runtime === "hardware" &&
        hardwareReady(node.hardware, until) &&
        approval?.imageDigest === policy.imageDigest &&
        Date.parse(approval.validUntil) > until &&
        approval.failureDomains.includes(node.failureDomain))
  )
}

export function canReserve(spent: number, reserved: number, amount: number, limit: number) {
  return spent + reserved < limit && amount <= limit - spent - reserved
}
