// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { z } from "zod"

export class Problem extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

export function requireAccess(allowed: unknown): asserts allowed {
  if (!allowed) throw new Problem(403, "forbidden")
}

export function found<T>(value: T | null | undefined): T {
  if (value == null) throw new Problem(404, "not_found")
  return value
}

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export function secret(): string {
  return randomBytes(32).toString("hex")
}

export function sameSecret(actual: string | null, expected: string): boolean {
  return actual !== null && timingSafeEqual(Buffer.from(hash(actual)), Buffer.from(hash(expected)))
}

export const id = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
  .refine((v) => v !== "." && v !== "..")
export const key = z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/)
export const name = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[^\p{Cc}]+$/u)
  .refine((s) => s.trim() === s)
export const subject = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\p{Cc}]+$/u)
export const volumes = z
  .array(id)
  .max(100)
  .refine((xs) => new Set(xs).size === xs.length)
  .default([])
export const empty = z.strictObject({})
export const paging = z.strictObject({
  cursor: id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})
export type Page = z.infer<typeof paging>

export function page<T>(items: T[], limit: number, cursor: (item: T) => string) {
  const last = items[limit - 1]
  return items.length > limit && last
    ? { items: items.slice(0, limit), nextCursor: cursor(last) }
    : { items }
}

export function params(request: Request) {
  const values = new URL(request.url).searchParams
  if (new Set(values.keys()).size !== values.size) throw new Problem(400, "invalid_request")
  return Object.fromEntries(values)
}

export async function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new Problem(415, "json_required")
  }
  if (new URL(request.url).search || !request.body) throw new Problem(400, "invalid_request")
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body) {
    size += chunk.byteLength
    if (size > 65536) throw new Problem(413, "too_large")
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new Problem(400, "invalid_request")
  }
}

export function precondition(request: Request): string {
  const value = request.headers.get("if-match")
  if (!value) throw new Problem(428, "precondition_required")
  const revision = /^"([1-9][0-9]{0,18})"$/.exec(value)?.[1]
  if (!revision) throw new Problem(400, "invalid_revision")
  return revision
}

export function match(actual: string, expected: string) {
  if (actual !== expected) throw new Problem(412, "revision_mismatch")
}

export function responseError(error: unknown) {
  const problem =
    error instanceof Problem
      ? error
      : error instanceof z.ZodError
        ? new Problem(400, "invalid_request")
        : new Problem(503, "state_unavailable")
  return Response.json(
    { error: { code: problem.code, message: problem.code.replaceAll("_", " ") } },
    { status: problem.status, ...(problem.status === 429 ? { headers: { "Retry-After": "5" } } : {}) },
  )
}
