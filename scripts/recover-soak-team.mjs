// SPDX-License-Identifier: AGPL-3.0-only

import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { cleanedRun, pacedFetch, receiptFor, retryRead, teamIdentity, teamTarget } from "./soak-team.mjs"
import { readCheckpoint, teamScope } from "./soak-team-checkpoint.mjs"

async function verifyRun(client, row, signal) {
  // A missing submission receipt must not starve the cancellation lookup.
  const lookups = [receiptFor(client, "run.submit", { key: row.submit }, signal)]
  if (row.cancel) lookups.push(receiptFor(client, "run.cancel", { key: row.cancel }, signal))
  const results = await Promise.allSettled(lookups)
  if (results.some((r) => r.status === "rejected")) return false
  const [submit, cancel] = results.map((r) => r.value)
  if (cancel && (cancel.resourceId !== submit.resourceId || cancel.id === submit.id)) return false
  for (;;) {
    const run = await retryRead(
      () => client.queue.get(submit.resourceId, { signal }),
      signal,
      undefined,
      true,
    )
    if (run.runId !== submit.resourceId || run.operationId !== submit.id || run.volumeId) return false
    if (run.cleanup) return cleanedRun(run) && run.reason !== "unknown_duration"
    await sleep(1000, undefined, { signal })
  }
}

// Check the whole pair before disclosing a single key, including when only
// one project had work in flight. A busy project is expected during recovery.
export async function recoverTeam(path, origin, accounts, signal = AbortSignal.timeout(70000)) {
  const identities = await Promise.all(
    accounts.map(({ client, target }) => retryRead(() => teamIdentity(client, target, signal), signal)),
  )
  const rows = readCheckpoint(path, teamScope(origin, accounts, identities))
  const checks = await Promise.all(
    rows.map(async (row) => {
      const cleaned = await verifyRun(accounts[row.project].client, row, signal).catch(() => false)
      return { project: row.project, sequence: row.sequence, cancellation: !!row.cancel, cleaned }
    }),
  )
  const usage = await Promise.all(
    accounts.map(async ({ client }) => {
      const status = await retryRead(() => client.queue.usage({ signal }), signal).catch(() => null)
      return status?.unknown === 0 && status.reservedMicros === 0
    }),
  )
  const unresolved = checks.filter((row) => !row.cleaned).length
  return {
    event: "recovery",
    checks,
    unresolved,
    usageClear: usage,
    clean: unresolved === 0 && usage.every(Boolean),
    complete: false,
    productionVerified: false,
  }
}

async function main(args) {
  const { values } = parseArgs({
    args,
    options: {
      target: { type: "string" },
      checkpoint: { type: "string" },
    },
  })
  if (!values.target || !values.checkpoint) throw new Error("Missing recovery input")
  const { baseUrl, accounts } = teamTarget(values.target)
  const { SandboxClient } = await import("../sdk/typescript/dist/index.js")
  const instances = []
  try {
    for (const target of accounts) {
      const client = new SandboxClient(target.token, {
        baseUrl,
        projectId: target.projectId,
        fetch: pacedFetch((url, options) => {
          if (options.method !== "GET") throw new Error("Read-only recovery")
          return globalThis.fetch(url, options)
        }),
      })
      instances.push({ target, client })
    }
    const result = await recoverTeam(values.checkpoint, baseUrl, instances)
    console.log(JSON.stringify(result))
    if (!result.clean) process.exitCode = 1
  } finally {
    for (const { client } of instances) client.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Recovery unverified. Check the private checkpoint, original scope and SDK build.")
    console.error("node scripts/recover-soak-team.mjs --target FILE --checkpoint OUT.pending.json")
    process.exitCode = 1
  })
}
