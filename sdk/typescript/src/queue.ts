// SPDX-License-Identifier: Apache-2.0

import * as wire from "@sandbox/contracts"
import type { Receipts, WriteOptions } from "./receipts.js"
import { APIError, type RequestOptions, segment, type Transport, validate } from "./transport.js"

// Project queue operations have different admission and cancellation semantics
// from immediate jobs. A run retains the submission receipt across revisions.
export class ProjectQueue {
  readonly #http: Transport
  readonly #receipts: Receipts
  readonly #changed: () => void

  constructor(http: Transport, receipts: Receipts, changed: () => void) {
    this.#http = http
    this.#receipts = receipts
    this.#changed = changed
  }

  projects(options: RequestOptions & { cursor?: string } = {}) {
    const suffix = options.cursor === undefined ? "" : `?cursor=${segment(options.cursor)}`
    return this.#http.get(`/v2/projects${suffix}`, wire.projectPageSchema, options)
  }

  #base() {
    const project = this.#http.projectId
    if (!project) throw new APIError(400, "project_required")
    return `/v2/projects/${segment(project)}`
  }

  async list(options: RequestOptions & { cursor?: string } = {}) {
    const { cursor, ...request } = options
    const suffix = cursor === undefined ? "" : `&cursor=${segment(cursor)}`
    const page = await this.#http.get(
      `${this.#base()}/runs?limit=100${suffix}`,
      wire.runPageSchema,
      request,
    )
    if (
      page.items.some((run) => run.projectId !== this.#http.projectId || run.runId === cursor) ||
      new Set(page.items.map((r) => r.runId)).size !== page.items.length ||
      (page.nextCursor !== undefined && page.nextCursor !== page.items.at(-1)?.runId)
    )
      throw new APIError(502, "unexpected_id")
    return page
  }

  async get(runId: string, options: RequestOptions = {}) {
    const run = await this.#http.get(`${this.#base()}/runs/${segment(runId)}`, wire.runSchema, options)
    if (run.projectId !== this.#http.projectId || run.runId !== runId)
      throw new APIError(502, "unexpected_id")
    return run
  }

  async usage(options: RequestOptions = {}) {
    const usage = await this.#http.get(`${this.#base()}/usage`, wire.projectUsageSchema, options)
    if (usage.projectId !== this.#http.projectId) throw new APIError(502, "unexpected_id")
    return usage
  }

  submit(intent: wire.QueuedIntent, options?: WriteOptions) {
    const data = validate(wire.queuedRequest, intent)
    const encoded = JSON.stringify(data)
    if (wire.byteLength(encoded) > 65536) throw new RangeError("Request exceeds 64 KiB")
    return this.#write(encoded, options, undefined, data.volumeId)
  }

  cancel(runId: string, revision: string, options?: WriteOptions) {
    if (!/^[1-9][0-9]{0,18}$/.test(revision)) throw new TypeError("Invalid run revision")
    return this.#write("{}", options, { runId, revision })
  }

  #write(
    data: string,
    options?: WriteOptions,
    cancel?: { runId: string; revision: string },
    volumeId?: string,
  ) {
    const runs = `${this.#base()}/runs`
    return this.#receipts.submit(
      {
        kind: cancel ? "run.cancel" : "run.submit",
        action: cancel ? "run.cancel" : "run.submit",
        path: cancel ? `${runs}/${segment(cancel.runId)}/cancel` : runs,
        ...(cancel ? { headers: { "If-Match": `"${cancel.revision}"` }, resourceId: cancel.runId } : {}),
        status: 202,
        data,
        schema: wire.runSchema,
        guard: (info) => {
          if (info.projectId !== this.#http.projectId || !info.features.includes("queue"))
            throw new APIError(501, "unsupported")
        },
        verify: (run, response) =>
          run.operationId === response.headers.get("X-Operation-Id") &&
          run.projectId === this.#http.projectId &&
          (cancel ? run.runId === cancel.runId : run.volumeId === volumeId),
        invalidate: this.#changed,
      },
      options,
    )
  }
}
