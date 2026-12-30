// SPDX-License-Identifier: Apache-2.0

import { z } from "zod/mini"
import { bearerSchema } from "./access.js"
import { count, resourceId, timestamp } from "./common.js"

const dimension = z.int().check(z.gte(1), z.lte(500))
export const sizeRequest = z.strictObject({ cols: dimension, rows: dimension })
export const ticketSchema = z.object({
  sessionId: resourceId,
  ticket: bearerSchema,
  expiresAt: timestamp,
})
export const streamRequest = z.strictObject({ ticket: bearerSchema, cursor: count })
export const ptyFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), control: bearerSchema, cursor: count }),
  z.object({ type: z.literal("data"), data: z.base64(), cursor: count, truncated: z.boolean() }),
  z.object({ type: z.literal("heartbeat"), cursor: count }),
  z.object({ type: z.literal("closed"), cursor: count, reason: z.string() }),
])
const control = { control: bearerSchema, seq: z.int().check(z.positive()) }
export const controlRequest = z.discriminatedUnion("type", [
  z.strictObject({
    ...control,
    type: z.literal("input"),
    data: z.base64().check(
      z.refine((data) => {
        const bytes = (data.length * 3) / 4 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
        return bytes > 0 && bytes <= 4096
      }),
    ),
  }),
  z.strictObject({ ...control, type: z.literal("resize"), cols: dimension, rows: dimension }),
  z.strictObject({ ...control, type: z.literal("detach") }),
])
export const controlAckSchema = z.object({ accepted: z.literal(true), seq: control.seq })
export type PtyFrame = z.infer<typeof ptyFrameSchema>

export const portSchema = z.int().check(z.gte(1), z.lte(65535))
export const previewRequest = z.strictObject({ port: portSchema })
export const revokePreviewRequest = z.strictObject({ previewId: resourceId })
export const previewSchema = z.pipe(
  z.object({
    previewId: resourceId,
    url: z.string(),
    ticket: bearerSchema,
    expiresAt: timestamp,
    port: portSchema,
  }),
  z.transform((grant) => {
    Object.defineProperty(grant, "ticket", { enumerable: false, writable: false, configurable: false })
    return grant
  }),
)
export const previewRevokedSchema = z.object({
  revoked: z.literal(true),
  previewId: z.optional(resourceId),
})
export type Preview = z.infer<typeof previewSchema>
