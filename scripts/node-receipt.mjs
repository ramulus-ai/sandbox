// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs"
import { join, resolve } from "node:path"

const hash = (value) => createHash("sha256").update(value).digest("hex")
const invalid = () => new Error("invalid_receipt")

// Use an immutable private snapshot. Only open the name derived from the
// authorized attempt. A missing file differs from a corrupt or unsafe one.
export function nodeReceipts(paths) {
  const dirs = paths.map((state) => {
    if (!state || realpathSync(state) !== resolve(state)) throw invalid()
    const s = statSync(state)
    if (!s.isDirectory() || s.uid !== process.getuid() || s.mode & 0o077) throw invalid()
    return resolve(state)
  })
  if (new Set(dirs).size !== dirs.length) throw invalid()
  return (attempt) => {
    const name = `${hash(attempt)}.json`
    let match
    for (const dir of dirs) {
      let fd
      try {
        fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      } catch (error) {
        if (error.code === "ENOENT") continue
        throw invalid()
      }
      try {
        const s = fstatSync(fd)
        if (
          match ||
          !s.isFile() ||
          s.nlink !== 1 ||
          s.uid !== process.getuid() ||
          (s.mode & 0o777) !== 0o600 ||
          !s.size ||
          s.size > 8192
        )
          throw invalid()
        const bytes = Buffer.alloc(s.size + 1)
        if (readSync(fd, bytes) !== s.size) throw invalid()
        const raw = bytes.subarray(0, s.size)
        const { data } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
        const checksum = hash(JSON.stringify(data))
        if (
          data.attemptId !== attempt ||
          !raw.equals(Buffer.from(JSON.stringify({ version: 1, data, checksum })))
        )
          throw invalid()
        match = { data, sha256: hash(raw) }
      } finally {
        closeSync(fd)
      }
    }
    return match
  }
}
