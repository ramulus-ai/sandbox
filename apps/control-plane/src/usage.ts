// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"
import { Problem, paging, params } from "./common.ts"
import type { Endpoints } from "./http.ts"
import type { QueueFactory } from "./queue.ts"

const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString())
const window = { from: instant, to: instant }
const costs = z.strictObject(window)
const ledger = paging.extend({
  ...window,
  summary: z.union([z.literal("include"), z.string().regex(/^[a-f0-9]{64}$/)]).optional(),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,128}$/)
    .optional(),
})

function validate(from: string, to: string) {
  const duration = Date.parse(to) - Date.parse(from)
  if (!(duration > 0 && duration <= 366 * 86400000)) throw new Problem(400, "invalid_window")
}

export function usageWindows(get: Endpoints["get"], queue: QueueFactory) {
  get("/ledger", "usage:read", async ({ db, s, request }) => {
    const { from, to, cursor, limit, summary } = ledger.parse(params(request))
    validate(from, to)
    const tx = queue(db)
    const result = await tx.ledgerPage(s.projectId, from, to, limit, cursor)
    if (!summary) return result
    const revision = await tx.ledgerRevision(s.projectId, from, to, s.authzVersion)
    if (revision === summary) return { ...result, revision }
    return { ...result, revision, costs: await tx.costs(s.projectId, from, to) }
  })
  get("/costs", "usage:read", async ({ db, s, request }) => {
    const { from, to } = costs.parse(params(request))
    validate(from, to)
    return queue(db).costs(s.projectId, from, to)
  })
}
