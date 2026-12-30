// SPDX-License-Identifier: Apache-2.0

import { z } from "zod/mini"
import {
  byteLength,
  count,
  minMemoryMB,
  page,
  resourceId,
  state,
  terminalInputLimit,
  timestamp,
  utf8,
} from "./common.js"

const argument = utf8.check(z.refine((value) => !value.includes("\0")))
export const jobRequest = z.strictObject({
  command: z.array(argument).check(
    z.minLength(1),
    z.maxLength(256),
    z.refine((args) => Boolean(args[0])),
  ),
  volumeId: z.optional(resourceId),
  cpus: z.optional(z.int().check(z.positive())),
  memoryMB: z.optional(z.int().check(z.gte(minMemoryMB))),
  timeoutSeconds: z.optional(z.int().check(z.positive())),
})
const inputSHA256 = z.optional(z.string().check(z.regex(/^[0-9a-f]{64}$/)))
export const jobState = z.enum([
  "running",
  "succeeded",
  "failed",
  "canceled",
  "timed_out",
  "interrupted",
  "recovery",
])
export const jobSchema = z.object({
  id: resourceId,
  operationId: resourceId,
  volumeId: z.optional(resourceId),
  createdAt: timestamp,
  finishedAt: z.optional(timestamp),
  state,
  exitCode: z.int(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  error: z.optional(z.string()),
  cleanup: z.boolean(),
  image: z.string(),
  cpus: count,
  memoryMB: count,
  timeoutSeconds: count,
  network: z.string(),
  templateId: z.optional(resourceId),
  templateVersion: z.optional(resourceId),
  inputSHA256,
})
export const jobsSchema = page(jobSchema)
export const terminalRequest = z.strictObject({
  input: argument.check(z.refine((value) => byteLength(value) <= terminalInputLimit)),
})
export const ackSchema = z.object({ accepted: z.literal(true) })
export const terminalSchema = z.object({
  cursor: count,
  data: z.base64(),
  truncated: z.boolean(),
  closed: z.boolean(),
})
export type Job = z.infer<typeof jobSchema>
export type JobRequest = z.infer<typeof jobRequest>
export type JobIntent = Omit<JobRequest, "command"> & { command: readonly string[] }
export type Terminal = z.infer<typeof terminalSchema>
export type TerminalAck = z.infer<typeof ackSchema>

export const templateSchema = z.object({
  id: resourceId,
  version: resourceId,
  name: z.string(),
  image: z.string(),
  workdir: z.string(),
  lockFile: z.string(),
  packageManager: z.string(),
  volumeIds: z.optional(z.array(resourceId)),
  inputSHA256,
  inputBytes: z.optional(count),
  excluded: z.array(z.string()),
})
export const templatesSchema = page(templateSchema)
export const templateRequest = z.strictObject({
  inputSHA256,
  templateId: resourceId,
  version: resourceId,
  volumeId: resourceId,
  ...z.pick(jobRequest, { cpus: true, memoryMB: true, timeoutSeconds: true }).shape,
})
export type Template = z.infer<typeof templateSchema>
export type TemplateIntent = z.infer<typeof templateRequest>
