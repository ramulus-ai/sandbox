// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs"
import type { Info, Job, Operation, Volume } from "@sandbox/contracts"
export const fixture: {
  info: Info
  job: Job
  futureVolume: Volume
  operation: Operation
  uploads: { size: number; allowed: boolean }[]
} = JSON.parse(readFileSync(new URL("../../../api/contracts/samples/v1.json", import.meta.url), "utf8"))
export const volume = {
  id: "v",
  name: "draft",
  createdAt: fixture.futureVolume.createdAt,
  state: "stopped",
}
export const job = fixture.job
export const info = fixture.info
export const operation = fixture.operation
export const credential = {
  id: "device",
  name: "device",
  createdAt: job.createdAt,
  expiresAt: "2099-01-01T00:00:00Z",
  revoked: false,
}
export const ok = (data: unknown, status = 200, id?: string) =>
  Response.json(data, { status, ...(id ? { headers: { "X-Operation-Id": id } } : {}) })
export const problem = (status: number, code: string, id?: string) =>
  ok({ error: { code, message: "omitted" } }, status, id)
export const binary = (value: Blob, headers: Record<string, string> = {}) =>
  new Response(value, { headers: { "Content-Type": "application/octet-stream", ...headers } })
export interface Call {
  path: string
  method: string
  headers: Headers
  data: unknown
  signal: AbortSignal
  init: RequestInit
}
export function server(handler: (call: Call) => Response | Promise<Response>, profile: Info = info) {
  const calls: Call[] = []
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const path = url.pathname + url.search
    const call = {
      path,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      data: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      signal: init.signal ?? new AbortController().signal,
      init,
    }
    calls.push(call)
    if (path === "/v1/info") return ok(profile)
    return handler(call)
  }
  return { calls, fetch }
}
export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { resolve, promise }
}
