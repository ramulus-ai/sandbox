// SPDX-License-Identifier: AGPL-3.0-only

export class SchedulerError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) {
    super(code)
    this.name = "SchedulerError"
    this.status = status
    this.code = code
  }
}

export function requireState(value: unknown, status: number, code: string): asserts value {
  if (!value) throw new SchedulerError(status, code)
}

export interface Actor {
  projectId: string
  credentialId: string
}
export interface RunInput {
  command: readonly string[]
  volumeId?: string
  cpus?: number
  memoryMB?: number
  timeoutSeconds?: number
  queueSeconds?: number
}
export interface Rates {
  cpuSecondMicros: number
  gibSecondMicros: number
}
export interface ProjectPolicy extends Rates {
  projectId: string
  organizationId: string
  trustDomain: string
  poolId: string
  imageDigest: string
  arch: "amd64" | "arm64"
  isolation?: "dedicated" | "hardware"
  maxConcurrent: number
  maxQueued: number
  hardLimitMicros: number
  softLimitMicros: number
  maxCpus?: number
  maxMemoryMB?: number
  maxTimeoutSeconds?: number
}

export type Outcome = "succeeded" | "failed" | "timed_out" | "canceled" | "interrupted"
export interface RunView {
  projectId: string
  runId: string
  operationId: string
  state: "queued" | "assigned" | "running" | "canceling" | "recovery" | Outcome
  revision: string
  createdAt: string
  deadline: string
  cleanup: boolean
  volumeId?: string
  reason?: string
  jobId?: string
  nodeId?: string
  startedAt?: string
  finishedAt?: string
  cpus?: number
  memoryMB?: number
  timeoutSeconds?: number
}

export interface NodeView {
  nodeId: string
  state: "ready" | "offline" | "draining" | "quarantined"
  capacity: number
  active: number
  revision: string
}
export interface UsageView {
  projectId: string
  spentMicros: number
  reservedMicros: number
  softLimitMicros: number
  hardLimitMicros: number
  warning: boolean
  blocked: boolean
  unknown: number
}
export interface Change {
  id: string
  previous: string
  projectId: string
  authzVersion: string
  entity: "run" | "node" | "usage" | "operation" | "volume"
  resourceId: string
  revision: string
  kind: "changed" | "removed" | "invalidate"
}
export interface Projection {
  projectId: string
  authzVersion: string
  cursor: string
  runs: RunView[]
  nodes: NodeView[]
  usage: UsageView
}

export interface Allocation {
  cpus: number
  memoryMB: number
  timeoutSeconds: number
}
export interface Offer extends Allocation {
  runId: string
  projectId: string
  attemptId: string
  nodeId: string
  leaseUntil: string
  imageDigest: string
  isolation: "hardware" | "dedicated"
  volumeId?: string
  volumeGeneration?: string
  head?: string
}
export interface StartGrant extends Offer {
  command: string[]
  stopAt: string
  network: "none"
}
export interface NodeProfile {
  nodeId: string
  poolId: string
  fingerprint: string
  arch: "amd64" | "arm64"
  location: string
  failureDomain: string
  capacity: number
  cpus: number
  memoryMB: number
  images: string[]
  hardware?: HardwareEvidence
}
export interface Inventory {
  bootId: string
  attempts: { attemptId: string; volumeGeneration?: string }[]
  images: string[]
  runtime: "dedicated" | "hardware"
  storage?: boolean
  hardQuota: boolean
  defaultDeny: boolean
}

export interface Completion {
  outcome: Outcome
  durationMs: number | null
  executionStartedAt?: string
  cleanupReceipt: string
  cleanupMs?: number
  destructionReceipt?: string
}
export interface HardwareEvidence {
  validUntil: string
  hardwareIsolation: string
  patchedHost: string
  verifiedBoot: string
  disposableKeys: string
  vmDestruction: string
  hardQuota: string
  denyByDefault: string
}
export interface SharedApproval {
  validUntil: string
  imageDigest: string
  failureDomains: string[]
  isolationReview: string
  storageReview: string
  networkReview: string
  previewReview: string
  cacheReview: string
  imageProvenance: string
  keyRevocation: string
  capacityDrill: string
  failoverDrill: string
  restoreDrill: string
  settlementWindows: [string, string]
  signedOffBy: string
  unresolvedBlockers: number
}
export type Gate = "admission" | "storage" | "isolation" | "capacity" | "recovery" | "settlement"
