// SPDX-License-Identifier: AGPL-3.0-only

import { newKey } from "@sandbox/sdk"
import { z } from "zod/mini"
import type { Platform } from "../../model/session.ts"

const text = z.string()
const list = z.array(text)
export const sessionSchema = z.object({
  authenticated: z.boolean(),
  providers: z.array(z.object({ type: text, name: text })),
  credentialId: z.optional(text),
  csrfToken: z.optional(text),
  expiresAt: z.optional(text),
  serverTime: z.optional(text),
  subject: z.optional(text),
  recent: z.optional(z.boolean()),
})
export const projectSchema = z.object({
  projectId: text,
  organizationId: text,
  name: text,
  roles: list,
  permissions: list,
  volumeIds: list,
  backupIds: list,
  authzVersion: text,
  revision: text,
})
export const member = z.object({
  id: text,
  kind: text,
  role: text,
  subject: text,
  volumeIds: z.nullable(list),
  revision: text,
})
export const account = z.object({
  id: text,
  name: text,
  permissions: list,
  volumeIds: z.nullable(list),
  expiresAt: text,
  revokedAt: z.nullish(text),
  revision: text,
})
export const audit = z.object({
  action: text,
  actorId: text,
  operationId: text,
  createdAt: text,
  resourceId: text,
  result: text,
})
export const policy = z.object({
  revision: text,
  policy: z.nullable(
    z.object({
      maxConcurrent: z.number(),
      maxQueued: z.number(),
      softLimitMicros: z.number(),
      hardLimitMicros: z.number(),
    }),
  ),
})
export const token = z.object({ id: text, token: z.optional(text) })
export const page = <T extends z.ZodMiniType>(schema: T) =>
  z.object({ items: z.array(schema), nextCursor: z.optional(text) })
export type Project = z.infer<typeof projectSchema>
export type Auth = z.infer<typeof sessionSchema>
export type Member = z.infer<typeof member>
export type Account = z.infer<typeof account>
export type Request = {
  body?: object
  key?: string
  download?: boolean
  method?: "POST" | "PUT"
  revision?: string
  signal?: AbortSignal
}
export function teamClient(
  platform: Pick<Platform, "fetch">,
  auth: Auth | undefined,
  lost: () => void,
  project?: string,
  track?: (key: string, pending: boolean) => void,
) {
  return async function request<T extends z.ZodMiniType>(
    path: string,
    schema: T,
    options: Request = {},
  ): Promise<z.infer<T>> {
    const url = project ? "/v2/projects/" + encodeURIComponent(project) + "/" + path : path
    const headers = new Headers({ Accept: "application/json" })
    const key = options.body ? (options.key ?? newKey()) : undefined
    if (key) {
      headers.set("Idempotency-Key", key)
      headers.set(
        "Content-Type",
        options.body instanceof Blob ? "application/octet-stream" : "application/json",
      )
      if (options.download) headers.set("Accept", "application/octet-stream")
      if (auth?.csrfToken) headers.set("X-CSRF-Token", auth.csrfToken)
      if (options.revision) headers.set("If-Match", '"' + options.revision + '"')
    }
    if (key) track?.(key, true)
    const limit = AbortSignal.timeout(options.body instanceof Blob || options.download ? 90000 : 20000)
    const response = await platform
      .fetch(url, {
        method: options.method ?? (key ? "POST" : "GET"),
        headers,
        mode: "same-origin",
        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
        signal: options.signal ? AbortSignal.any([limit, options.signal]) : limit,
        ...(key
          ? { body: options.body instanceof Blob ? options.body : JSON.stringify(options.body) }
          : {}),
      })
      .catch((error) => {
        throw key ? { code: "unknown_outcome", key } : error
      })
    if (response.status === 401) {
      if (key) track?.(key, false)
      if (!options.signal?.aborted) lost()
      throw { code: "unauthorized" }
    }
    const value: unknown =
      options.download && response.ok
        ? {
            blob: await response.blob().catch(() => undefined),
            digest: response.headers.get("X-Sandbox-SHA256"),
          }
        : await response.json().catch(() => undefined)
    if (!response.ok) {
      const info = z.object({ error: z.object({ code: text }) }).safeParse(value)
      if (key && (response.status >= 500 || info.data?.error.code === "unknown_outcome"))
        throw { key, code: "unknown_outcome" }
      if (key) track?.(key, false)
      throw { code: info.data?.error.code ?? "error", status: response.status }
    }
    const data = schema.safeParse(value)
    if (!data.success) throw key ? { code: "unknown_outcome", key } : data.error
    if (key) track?.(key, false)
    return data.data
  }
}
export type TeamRequest = ReturnType<typeof teamClient>
