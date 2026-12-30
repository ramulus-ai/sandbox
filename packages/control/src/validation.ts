// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod"
import { requireState } from "./domain/model.ts"

export const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
export const key = z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/)
export const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
export const revision = z.string().regex(/^[1-9]\d{0,18}$/)
export const actorSchema = z.strictObject({ projectId: id, credentialId: id })
const positive = z.int().positive()
const money = z.int().nonnegative()
const cpus = positive.max(256)
const memoryMB = z.int().min(32).max(1048576)
const seconds = positive.max(86400)
const arch = z.enum(["amd64", "arm64"])
const runtime = z.enum(["dedicated", "hardware"])
const images = z.array(digest).max(1024)
const utc = z.iso.datetime()
export const limitSchema = positive.max(100)
export const gateSchema = z.enum([
  "admission",
  "isolation",
  "storage",
  "capacity",
  "recovery",
  "settlement",
])
export const projectSchema = z
  .strictObject({
    projectId: id,
    organizationId: id,
    trustDomain: id,
    poolId: id,
    imageDigest: digest,
    arch,
    isolation: runtime.default("dedicated"),
    maxConcurrent: positive.max(100000),
    maxQueued: positive.max(100000),
    hardLimitMicros: money,
    softLimitMicros: money,
    cpuSecondMicros: money,
    gibSecondMicros: money,
    maxCpus: cpus.default(1),
    maxMemoryMB: memoryMB.default(512),
    maxTimeoutSeconds: seconds.default(300),
  })
  .refine((v) => v.softLimitMicros <= v.hardLimitMicros)
export const volumeSchema = z.strictObject({ projectId: id, volumeId: id, location: id })
const arg = z
  .string()
  .max(65536)
  .refine((s) => !s.includes("\0") && Buffer.from(s).toString() === s)
export const runSchema = z.strictObject({
  command: z
    .array(arg)
    .min(1)
    .max(256)
    .refine((argv) => !!argv[0] && Buffer.byteLength(JSON.stringify(argv)) <= 65536),
  cpus: cpus.optional(),
  memoryMB: memoryMB.optional(),
  timeoutSeconds: seconds.optional(),
  queueSeconds: seconds.optional(),
  volumeId: id.optional(),
})
export const nodeSchema = z.strictObject({
  nodeId: id,
  poolId: id,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  arch,
  location: id,
  failureDomain: id,
  capacity: positive.max(10000),
  cpus,
  memoryMB,
  images,
  hardware: z
    .strictObject({
      validUntil: utc,
      hardwareIsolation: id,
      patchedHost: id,
      verifiedBoot: id,
      disposableKeys: id,
      vmDestruction: id,
      hardQuota: id,
      denyByDefault: id,
    })
    .optional(),
})
export const inventorySchema = z.strictObject({
  bootId: id,
  attempts: z.array(z.strictObject({ attemptId: id, volumeGeneration: revision.optional() })).max(10000),
  images,
  runtime,
  storage: z.boolean().optional(),
  hardQuota: z.boolean(),
  defaultDeny: z.boolean(),
})
export const approvalSchema = z.strictObject({
  validUntil: utc,
  imageDigest: digest,
  failureDomains: z.array(id).min(2).max(100),
  isolationReview: id,
  storageReview: id,
  networkReview: id,
  previewReview: id,
  cacheReview: id,
  imageProvenance: id,
  keyRevocation: id,
  capacityDrill: id,
  failoverDrill: id,
  restoreDrill: id,
  settlementWindows: z.tuple([id, id]),
  signedOffBy: id,
  unresolvedBlockers: money,
})
export const completionSchema = z.strictObject({
  outcome: z.enum(["succeeded", "failed", "canceled", "timed_out", "interrupted"]),
  durationMs: z.int().nonnegative().max(86400000).nullable(),
  executionStartedAt: z.iso.datetime({ precision: 3 }).optional(),
  cleanupReceipt: id,
  cleanupMs: z.int().nonnegative().max(86400000).optional(),
  destructionReceipt: id.optional(),
})

export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input)
  requireState(result.success, 400, "invalid_request")
  return result.data
}
