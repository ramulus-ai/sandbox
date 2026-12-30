// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { loadClient, targetFile } from "./soak.mjs"
import { readCheckpoint } from "./soak-checkpoint.mjs"

// A standalone start receipt settles with the job. Cancellation has its own
// successful receipt even when the process exits before cancellation wins.
const terminal = new Map([
  ["succeeded", "succeeded"],
  ["failed", "failed"],
  ["canceled", "failed"],
  ["timed_out", "failed"],
  ["interrupted", "interrupted"],
])

async function reconcile(client, row, image, signal, seen) {
  const lookup = async (key) => client.recover({ key }, { signal, timeoutMs: 5000 })
  // Always finish both lookups, even when one key is still invisible.
  const records = await Promise.allSettled([
    lookup(row.start),
    row.cancel ? lookup(row.cancel) : undefined,
  ])
  if (records.some((r) => r.status === "rejected")) return false
  const [start, cancel] = records.map((r) => r.value)
  if (start?.action !== "job.start" || !start.id || seen.has(start.id)) return false
  seen.add(start.id)
  const id = start.resourceId
  // A recorded admission refusal has no job. Absence of a receipt proves nothing.
  if (id === "")
    return (
      !row.cancel &&
      start.state === "failed" &&
      !!start.error &&
      start.error !== "unknown_outcome" &&
      Number.isFinite(Date.parse(start.finishedAt))
    )
  if (!id || seen.has(id)) return false
  seen.add(id)
  if (row.cancel) {
    if (
      cancel?.action !== "job.cancel" ||
      cancel.state !== "succeeded" ||
      !Number.isFinite(Date.parse(cancel.finishedAt)) ||
      cancel.resourceId !== id ||
      !cancel.id ||
      seen.has(cancel.id)
    )
      return false
    seen.add(cancel.id)
  }
  const job = await client.wait(id, { signal, timeoutMs: 30000 })
  if (
    job.id !== id ||
    job.operationId !== start.id ||
    job.volumeId ||
    job.templateId ||
    job.network !== "none" ||
    job.image !== image ||
    job.cpus !== 1 ||
    job.memoryMB !== 32 ||
    ![1, 12].includes(job.timeoutSeconds) ||
    !job.cleanup ||
    !terminal.has(job.state) ||
    !Number.isFinite(Date.parse(job.finishedAt))
  )
    return false
  const final = start.state === "running" ? await lookup(row.start) : start
  return (
    final?.id === start.id &&
    final.action === "job.start" &&
    final.resourceId === id &&
    Number.isFinite(Date.parse(final.finishedAt)) &&
    final.state === terminal.get(job.state)
  )
}

export async function recoverSoak(path, target, client, signal = AbortSignal.timeout(45000)) {
  if (client.origin !== target.baseUrl) throw new Error("Changed recovery target")
  const info = await client.info({ force: true, signal })
  const { run, pending } = readCheckpoint(path, target, info)
  const seen = new Set()
  const checks = await Promise.all(
    pending.map(async (row) => ({
      sequence: row.sequence,
      cancellation: !!row.cancel,
      cleaned: await reconcile(client, row, target.image, signal, seen).catch(() => false),
    })),
  )
  let usageClear = false
  try {
    const usage = await client.usage({ force: true, signal })
    usageClear = usage.running === 0 && usage.cleanupPending === 0
  } catch {
    // Unavailable usage leaves the drain unverified.
  }
  const unresolved = checks.filter((row) => !row.cleaned).length
  return {
    event: "recovery",
    run,
    checks,
    unresolved,
    usageClear,
    clean: unresolved === 0 && usageClear,
    complete: false,
    qualifying: false,
    productionVerified: false,
  }
}

export async function readOnlyFetch(url, options) {
  if (options.method !== "GET") throw new Error("Read-only recovery")
  return globalThis.fetch(url, options)
}

async function main(args) {
  const { values } = parseArgs({
    args,
    options: { target: { type: "string" }, checkpoint: { type: "string" } },
  })
  if (!values.target || !values.checkpoint) throw new Error("Missing recovery input")
  const target = targetFile(values.target)
  const SandboxClient = await loadClient()
  const client = new SandboxClient(target.token, { baseUrl: target.baseUrl, fetch: readOnlyFetch })
  try {
    const result = await recoverSoak(values.checkpoint, target, client)
    console.log(JSON.stringify(result))
    if (!result.clean) process.exitCode = 1
  } finally {
    client.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Recovery unverified. Check the private checkpoint, original scope and SDK build.")
    console.error("node scripts/recover-soak.mjs --target FILE --checkpoint OUT.pending.json")
    process.exitCode = 1
  })
}
