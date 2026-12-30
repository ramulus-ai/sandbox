// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from "node:crypto"
import { lstatSync } from "node:fs"
import { link, open, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Problem } from "./common.ts"

type Counts = { sources: number; duplicates: number }
type Capture = (write: (rows: readonly object[]) => Promise<void>) => Promise<Counts>

export function encodeBatch(rows: readonly object[], bytes: number) {
  const lines = rows.map((row) => {
    const line = `${JSON.stringify(row)}\n`
    const size = Buffer.byteLength(line)
    bytes += size
    if (size > 4096 || bytes > 2 ** 31) throw new Problem(413, "ledger_export_too_large")
    return line
  })
  return { chunk: lines.join(""), bytes }
}

// The capture promise includes COMMIT. A same-directory hard link publishes
// the complete file atomically and also rejects a racing destination.
export async function publishLedger(path: string, capture: Capture) {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Problem(409, "output_exists")
  const pending = join(dirname(path), `.ledger-${randomUUID()}.tmp`)
  const hash = createHash("sha256")
  let bytes = 0
  const file = await open(pending, "wx", 0o600)
  async function write(rows: readonly object[]) {
    const batch = encodeBatch(rows, bytes)
    await file.writeFile(batch.chunk)
    hash.update(batch.chunk)
    bytes = batch.bytes
  }
  try {
    let counts: Counts
    try {
      counts = await capture(write)
      await write([counts])
      await file.sync()
    } finally {
      await file.close()
    }
    await link(pending, path)
    return { ...counts, bytes, sha256: hash.digest("hex") }
  } finally {
    await unlink(pending)
  }
}
