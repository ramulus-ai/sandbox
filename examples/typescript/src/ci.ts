// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { newKey, type SandboxClient, Unconfirmed } from "@sandbox/sdk"
import { connect, failed, saveNew } from "./common.js"

// Same disposable workload as the public Go CI example.
const source = String.raw`printf 'release-%s\n' "$1"`
const build = String.raw`set -eu
printf '%s\n' "$1" > build.sh
sh -n build.sh
sh build.sh 42 > artifact.txt
test "$(cat artifact.txt)" = release-42
printf 'Build passed\nArtifact: %s\nChecks: syntax, release label\n' "$(cat artifact.txt)"`

type Options = {
  out: string
  receipt: string
  resume?: boolean
  job?: string | undefined
  signal: AbortSignal
}
export async function pipeline(client: SandboxClient, { out, receipt, resume, job, signal }: Options) {
  let id = job
  if (!id) {
    const profile = await client.info({ signal })
    const key = newKey()
    let lookup: string = key
    if (resume) {
      const saved: unknown = JSON.parse(await readFile(receipt, "utf8"))
      if (
        !saved ||
        typeof saved !== "object" ||
        !("key" in saved) ||
        typeof saved.key !== "string" ||
        !("credentialId" in saved) ||
        saved.credentialId !== profile.credentialId ||
        !("origin" in saved) ||
        saved.origin !== client.origin
      )
        throw new Error("Receipt is outside this session")
      lookup = saved.key
    } else {
      await saveNew(
        receipt,
        `${JSON.stringify({ key, credentialId: profile.credentialId, origin: client.origin })}\n`,
      )
      try {
        id = (
          await client.run(
            { command: ["sh", "-c", build, "ci", source], cpus: 1, memoryMB: 128, timeoutSeconds: 30 },
            { key, signal },
          )
        ).id
      } catch (error) {
        if (!(error instanceof Unconfirmed)) throw error
      }
    }
    if (!id) {
      const operation = await client.recover({ key: lookup }, { signal })
      if (operation?.action !== "job.start" || !operation.resourceId) throw new Unconfirmed(lookup)
      id = operation.resourceId
    }
  }
  const report = await client.wait(id, { signal })
  if (
    report.volumeId ||
    report.state !== "succeeded" ||
    report.exitCode !== 0 ||
    !report.cleanup ||
    report.truncated ||
    !report.stdout
  )
    throw new Error("Incomplete build report")
  await saveNew(out, report.stdout)
  return report.id
}

async function main() {
  const { values } = parseArgs({
    options: {
      job: { type: "string" },
      receipt: { type: "string", default: "ci-receipt.json" },
      resume: { type: "boolean", default: false },
      out: { type: "string", default: "ci-report.txt" },
    },
  })
  if (values.job && values.resume) throw new Error("Choose a single recovery method")
  const client = await connect()
  try {
    const job = await pipeline(client, { ...values, signal: AbortSignal.timeout(120000) })
    console.log("Verified build and cleanup for job", job)
  } finally {
    client.close()
  }
}
if (import.meta.main) main().catch(failed)
