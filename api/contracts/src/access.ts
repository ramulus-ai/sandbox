// SPDX-License-Identifier: Apache-2.0

import { z } from "zod/mini"
import { count, nameSchema, page, resourceId, timestamp } from "./common.js"

export const limitsSchema = z.object({
  cpus: z.int().check(z.positive()),
  memoryMB: z.int().check(z.positive()),
  timeoutSeconds: z.int().check(z.positive()),
  outputBytes: count,
  volumeBytes: count,
  concurrent: count,
  volumes: count,
})
// The original Go handler sends an empty string for unscoped principals.
const scope = z.optional(z.union([z.literal(""), resourceId]))
export const infoSchema = z.object({
  version: z.literal("v1"),
  features: z.array(z.string()),
  limits: limitsSchema,
  previewPorts: z.optional(z.array(z.int().check(z.gte(1), z.lte(65535)))),
  image: z.string(),
  runnerReady: z.boolean(),
  backupConfigured: z.boolean(),
  backupOnline: z.boolean(),
  admin: z.boolean(),
  credentialId: resourceId,
  credentialExpiresAt: z.optional(timestamp),
  backupIndependent: z.optional(z.boolean()),
  volumeId: scope,
  isolation: z.string(),
  network: z.string(),
  sourceUrl: z.string(),
  projectId: z.optional(resourceId),
  authzVersion: z.optional(resourceId),
})
const timing = z.object({ count, errors: count, totalUs: count, maxUs: count })
// Whitelist aggregate counters. Never include commands, paths, IDs or credentials in diagnostics.
const operator = z.object({
  production: z.boolean(),
  startupUs: count,
  api: timing,
  commit: timing,
  snapshot: timing,
  restore: timing,
  checkpoint: z.optional(timing),
  checkpointPhase: z.optional(z.string()),
  lastCheckpointPoint: z.optional(timestamp),
  lastCheckpointFailed: z.optional(z.boolean()),
  overload: count,
  recoveryVolumes: count,
  writeWindowExpired: count,
  oldestChangeSeconds: count,
  invalidSnapshots: count,
  lastSnapshotReadbackAt: z.nullish(timestamp),
  transfers: count,
  reservedTransferBytes: count,
  stateRevision: count,
  assignedSlots: z.optional(count),
  backupWritable: z.optional(z.boolean()),
  unavailableSlots: z.optional(count),
  totalSlots: z.optional(count),
  backupCheckedAt: z.optional(timestamp),
  backupFreeBytes: z.optional(count),
  backupFreeInodes: z.optional(count),
})
export const usageSchema = z.object({
  jobs: z.object({
    completed: count,
    succeeded: count,
    interrupted: count,
    wallMs: count,
    allocatedCpuMs: count,
  }),
  running: count,
  cleanupPending: count,
  volumes: count,
  snapshots: count,
  changedVolumes: count,
  backupWarnings: count,
  backupErrors: count,
  backupConfigured: z.boolean(),
  backupOnline: z.boolean(),
  admissionPaused: z.boolean(),
  operator: z.optional(operator),
})
export const credentialSchema = z.object({
  id: resourceId,
  name: z.string(),
  volumeId: scope,
  createdAt: timestamp,
  expiresAt: timestamp,
  revoked: z.boolean(),
})
export const credentialsSchema = page(credentialSchema)
export const bearerSchema = z.string().check(z.regex(/^[\x21-\x7e]+$/))
export const issuedSchema = z.pipe(
  z.extend(credentialSchema, { token: bearerSchema }),
  z.transform((value) => {
    // Only the dedicated delivery component should access the secret. Never
    // include it in object spreads, diagnostic JSON or receipt metadata.
    Object.defineProperty(value, "token", { enumerable: false, writable: false, configurable: false })
    return value
  }),
)
export const pairingCode = z.string().check(z.regex(/^[0-9A-F]{8}$/))
export const issueRequest = z.strictObject({
  name: nameSchema,
  ttlSeconds: z.int().check(z.gte(60), z.lte(2592000)),
  volumeId: scope,
})
export const approvalRequest = z.extend(issueRequest, { code: pairingCode })
export const challengeSchema = z.object({
  code: pairingCode,
  verifier: bearerSchema,
  expiresAt: timestamp,
})
export const pollRequest = z.strictObject({ verifier: bearerSchema })
export const pendingSchema = z.object({ pending: z.literal(true) })
export const deliverySchema = z.object({ token: bearerSchema })
export type Info = z.infer<typeof infoSchema>
export type Limits = z.infer<typeof limitsSchema>
export type Usage = z.infer<typeof usageSchema>
export type Credential = z.infer<typeof credentialSchema>
export type IssuedCredential = z.infer<typeof issuedSchema>
export type CredentialRequest = z.infer<typeof issueRequest>
