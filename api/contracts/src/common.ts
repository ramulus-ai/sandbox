// SPDX-License-Identifier: Apache-2.0

import { z } from "zod/mini"

export const uploadLimit = 16 * 1024 * 1024
export const terminalInputLimit = 4096
export const minMemoryMB = 32

const encoder = new TextEncoder()
export function byteLength(value: string) {
  return encoder.encode(value).byteLength
}

// JSON strings can contain isolated surrogates. Do not silently turn them
// into replacement characters when computing lengths or encoding URLs.
export const utf8 = z.string().check(z.refine((value) => !/\p{Cs}/u.test(value)))
export const resourceId = utf8.check(
  z.refine(
    (value) => value !== "." && value !== ".." && value.length > 0 && !/[/\\?#\s\p{Cc}]/u.test(value),
  ),
)
export const keySchema = z.string().check(z.regex(/^[A-Za-z0-9_.:-]{8,128}$/))
export const nameSchema = utf8.check(
  z.refine(
    (value) =>
      value.length > 0 && value.trim() === value && byteLength(value) <= 120 && !/\p{Cc}/u.test(value),
  ),
)
export const filePath = utf8.check(
  z.refine((value) => {
    if (byteLength(value) > 4095 || /[\\:\p{Cc}]/u.test(value)) return false
    const parts = value.split("/")
    return (
      parts.length <= 64 &&
      parts.every((part) => part !== "" && part !== "." && part !== ".." && byteLength(part) <= 255)
    )
  }),
)
export const timestamp = z.iso.datetime()
export const count = z.int().check(z.nonnegative())
export const state = z.string().check(z.minLength(1))
export const etagSchema = z.string().check(z.regex(/^"[\x21\x23-\x7e]*"$/))
export const emptyRequest = z.strictObject({})
export const namedRequest = z.strictObject({ name: nameSchema })
export const deleteRequest = z.strictObject({ confirm: resourceId })
export const deletionSchema = z.object({ id: resourceId, deleted: z.literal(true) })
export const errorSchema = z.object({
  error: z.object({ code: z.string().check(z.regex(/^[a-zA-Z0-9_.-]{1,80}$/)), message: z.string() }),
  operationId: z.optional(resourceId),
})
export const page = <T extends z.ZodMiniType>(item: T) => z.object({ items: z.array(item) })
export type Deletion = z.infer<typeof deletionSchema>
export type ErrorResponse = z.infer<typeof errorSchema>
