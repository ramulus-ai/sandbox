// SPDX-License-Identifier: Apache-2.0

import { z } from "zod/mini"
import { count, resourceId, state, timestamp } from "./common.js"
import { type JobIntent, jobRequest } from "./jobs.js"

// Compare canonical decimal revisions without rounding through JS numbers.
// Cursors, including numeric-looking cursors, remain opaque.
export const revision = z.string().check(z.regex(/^(0|[1-9]\d*)$/))
export const cursor = z.string().check(z.regex(/^[\x21-\x7e]{1,4096}$/))
export function compareRevision(a: string, b: string) {
  revision.parse(a)
  revision.parse(b)
  return a.length - b.length || (a === b ? 0 : a < b ? -1 : 1)
}
export const queuedRequest = z.extend(jobRequest, {
  queueSeconds: z.optional(z.int().check(z.gte(1), z.lte(86400))),
})
export type QueuedIntent = JobIntent & { queueSeconds?: number }

export const projectPageSchema = z.object({
  items: z.array(
    z.object({
      projectId: resourceId,
      organizationId: resourceId,
      name: z.string(),
      revision,
      authzVersion: cursor,
      roles: z.array(z.string()),
      permissions: z.array(z.string()),
      volumeIds: z.array(resourceId),
      backupIds: z.array(resourceId),
    }),
  ),
  nextCursor: z.optional(resourceId),
})
export type ProjectPage = z.infer<typeof projectPageSchema>

export const runSchema = z.object({
  runId: resourceId,
  operationId: resourceId,
  projectId: resourceId,
  state,
  createdAt: timestamp,
  deadline: timestamp,
  revision,
  cleanup: z.boolean(),
  volumeId: z.optional(resourceId),
  jobId: z.optional(resourceId),
  nodeId: z.optional(resourceId),
  reason: z.optional(z.string()),
  canCancel: z.optional(z.boolean()),
  startedAt: z.optional(timestamp),
  finishedAt: z.optional(timestamp),
  cpus: z.optional(count),
  memoryMB: z.optional(count),
  timeoutSeconds: z.optional(count),
})
export const runPageSchema = z.object({
  items: z.array(runSchema).check(z.maxLength(100)),
  nextCursor: z.optional(resourceId),
})
export type RunPage = z.infer<typeof runPageSchema>
export const nodeSchema = z.object({
  nodeId: resourceId,
  state,
  revision,
  capacity: count,
  active: count,
})
export const projectUsageSchema = z.object({
  projectId: resourceId,
  reservedMicros: count,
  spentMicros: count,
  hardLimitMicros: count,
  softLimitMicros: count,
  warning: z.boolean(),
  blocked: z.boolean(),
  unknown: count,
})
export const projectionSchema = z
  .object({
    projectId: resourceId,
    authzVersion: cursor,
    cursor,
    runs: z.array(runSchema),
    nextRunCursor: z.optional(resourceId),
    nodes: z.array(nodeSchema),
    usage: z.optional(projectUsageSchema),
  })
  .check(
    z.refine(
      (view) =>
        view.runs.every((run) => run.projectId === view.projectId) &&
        (!view.usage || view.usage.projectId === view.projectId) &&
        new Set(view.runs.map((run) => run.runId)).size === view.runs.length &&
        new Set(view.nodes.map((node) => node.nodeId)).size === view.nodes.length,
    ),
  )
export const changeSchema = z.object({
  id: cursor,
  previous: cursor,
  projectId: resourceId,
  authzVersion: cursor,
  entity: z.enum(["run", "volume", "snapshot", "operation", "node", "usage"]),
  resourceId,
  revision,
  kind: z.enum(["changed", "removed", "invalidate"]),
})
export type RunView = z.infer<typeof runSchema>
export type NodeView = z.infer<typeof nodeSchema>
export type UsageView = z.infer<typeof projectUsageSchema>
export type Change = z.infer<typeof changeSchema>
export type ProjectProjection = z.infer<typeof projectionSchema>

export const eventPageSchema = z.object({
  items: z.array(changeSchema).check(z.maxLength(100)),
  cursor,
  more: z.boolean(),
})
