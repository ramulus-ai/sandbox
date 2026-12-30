// SPDX-License-Identifier: Apache-2.0

import { z } from "zod/mini"
import { count, etagSchema, filePath, page, resourceId, state, timestamp } from "./common.js"

// Preserve future states on the wire. Callers can render an unknown state
// without treating it as actionable.
export const volumeState = z.enum(["stopped", "ready", "busy", "recovery"])
export const operationState = z.enum(["running", "succeeded", "failed", "interrupted"])
export const volumeSchema = z.object({
  id: resourceId,
  name: z.string(),
  state,
  createdAt: timestamp,
  storageError: z.optional(z.boolean()),
  generation: z.optional(count),
  deletePending: z.optional(z.boolean()),
  dirtySince: z.optional(timestamp),
  lastBackupAt: z.optional(timestamp),
  backupError: z.optional(z.string()),
})
export const fileSchema = z.object({ path: filePath, size: count })
export const revisionSchema = z.extend(fileSchema, { etag: etagSchema })
export const snapshotSchema = z.object({
  id: resourceId,
  volumeId: resourceId,
  createdAt: timestamp,
  automatic: z.boolean(),
  verifiedAt: z.optional(timestamp),
  invalid: z.optional(z.boolean()),
  generation: z.optional(count),
  stateRevision: z.optional(count),
  sha256: z.optional(z.string()),
})
export const operationSchema = z.object({
  id: resourceId,
  action: z.string().check(z.minLength(1)),
  resourceId: z.union([z.literal(""), resourceId]),
  state,
  createdAt: timestamp,
  finishedAt: z.optional(timestamp),
  error: z.optional(z.string()),
})
export const volumesSchema = page(volumeSchema)
export const filesSchema = page(fileSchema)
export const snapshotsSchema = page(snapshotSchema)
export const operationsSchema = page(operationSchema)
export type Volume = z.infer<typeof volumeSchema>
export type FileEntry = z.infer<typeof fileSchema>
export type FileRevision = z.infer<typeof revisionSchema>
export type Snapshot = z.infer<typeof snapshotSchema>
export type Operation = z.infer<typeof operationSchema>
