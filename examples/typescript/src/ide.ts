// SPDX-License-Identifier: Apache-2.0

import { parseArgs } from "node:util"
import type { SandboxClient } from "@sandbox/sdk"
import { connect, failed } from "./common.js"

const path = "draft.txt"
const draft = "Uncommitted edits\nSecond line with UTF-8 text ✓\n"

export async function save(client: SandboxClient, signal: AbortSignal) {
  const info = await client.info({ signal })
  const volume = await client.create("ide-draft", { signal })
  await client.wake(volume.id, { signal })
  const data = new Blob([draft])
  if (info.features.includes("file-revisions")) {
    await client.writeFile(volume.id, path, data, null, { signal })
  } else {
    // Only use legacy PUT on this newly created, dedicated workspace.
    await client.upload(volume.id, path, data, { signal })
  }
  const stopped = await client.stop(volume.id, { signal })
  if (stopped.state !== "stopped") throw new Error("Workspace did not stop")
  const snapshot = await client.backup(volume.id, { signal })
  return { volumeId: volume.id, snapshotId: snapshot.id }
}

export async function restore(client: SandboxClient, snapshot: string, signal: AbortSignal) {
  const copy = await client.restore(snapshot, "ide-recovered", { signal })
  if (copy.state !== "stopped") throw new Error("Unexpected restored state")
  const bytes = await (await client.download(copy.id, path, { signal })).arrayBuffer()
  if (!Buffer.from(bytes).equals(Buffer.from(draft, "utf8"))) throw new Error("Draft differs")
  return { id: copy.id, bytes: bytes.byteLength }
}

async function main() {
  const { values } = parseArgs({
    options: { snapshot: { type: "string" }, "save-only": { type: "boolean" } },
  })
  if (values.snapshot && values["save-only"]) throw new Error("Choose save or restore")
  const signal = AbortSignal.timeout(120000)
  let snapshot = values.snapshot
  if (!snapshot) {
    const source = await connect()
    try {
      const result = await save(source, signal)
      snapshot = result.snapshotId
      console.log("Kept original workspace", result.volumeId, "and snapshot", snapshot)
    } finally {
      source.close()
    }
  }
  if (values["save-only"]) return
  const destination = await connect()
  try {
    const copy = await restore(destination, snapshot, signal)
    console.log("Verified", copy.bytes, "draft bytes on new workspace", copy.id)
  } finally {
    destination.close()
  }
}
if (import.meta.main) main().catch(failed)
