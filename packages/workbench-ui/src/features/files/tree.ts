// SPDX-License-Identifier: AGPL-3.0-only
import type { FileEntry } from "@sandbox/sdk"
export type Row = { file: FileEntry; folder: boolean; name: string }
export function entries(files: FileEntry[], dir: string, filter: string): Row[] {
  const tree = new Map<string, Row>()
  const prefix = dir ? dir + "/" : ""
  const term = filter.trim().toLowerCase()
  for (const file of files) {
    if (term) {
      if (file.path.toLowerCase().includes(term))
        tree.set(file.path, { file, name: file.path, folder: false })
      continue
    }
    if (!file.path.startsWith(prefix)) continue
    const part = file.path.slice(prefix.length)
    const index = part.indexOf("/")
    if (index === -1) tree.set(file.path, { file, folder: false, name: part })
    else {
      const name = part.slice(0, index)
      const path = prefix + name
      if (!tree.has(path)) tree.set(path, { file: { path, size: 0 }, folder: true, name })
    }
  }
  return [...tree.values()].sort(
    (a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name),
  )
}
export async function decode(blob: Blob) {
  if (blob.size > 524288) return
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await blob.arrayBuffer(),
    )
    if (!text.includes("\0")) return text
  } catch {
    /* invalid UTF-8 */
  }
}
export function changedLines(base: string, draft: string) {
  const before = base.split("\n"),
    after = draft.split("\n")
  let start = 0
  let end = 0
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++
  while (
    end < Math.min(before.length, after.length) - start &&
    before[before.length - end - 1] === after[after.length - end - 1]
  )
    end++
  return {
    line: start + 1,
    removed: before.slice(start, before.length - end),
    added: after.slice(start, after.length - end),
  }
}
