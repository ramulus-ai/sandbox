// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto"
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

// One submission and at most one outstanding cancellation per active slot.
const maxSlots = 2 * 128
const maxBytes = 65536
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function check(ok) {
  if (!ok) throw new Error("Invalid team checkpoint or changed scope")
}

export function teamScope(origin, accounts, identities) {
  check(origin && accounts.length === 2 && identities.length === 2)
  const scopes = accounts.map(({ target }, i) => {
    const { credential, authzVersion } = identities[i]
    check(credential && authzVersion)
    return [target.organizationId, target.projectId, credential, authzVersion]
  })
  return createHash("sha256")
    .update(JSON.stringify([origin, scopes]))
    .digest("hex")
}

export function readCheckpoint(path, scope) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(s.isFile() && s.nlink === 1 && s.uid === process.getuid() && !(s.mode & 0o077))
    check(s.size > 0 && s.size <= maxBytes)
    const bytes = Buffer.alloc(s.size + 1)
    check(readSync(fd, bytes) === s.size)
    const data = JSON.parse(bytes.toString("utf8", 0, s.size))
    check(data.version === 1 && data.scope === scope && Object.keys(data).length === 3)
    const rows = data.pending
    check(Array.isArray(rows) && rows.length <= maxSlots)
    const keys = new Set()
    const sequences = new Set()
    for (const row of rows) {
      check([0, 1].includes(row.project) && Number.isSafeInteger(row.sequence) && row.sequence > 0)
      check(!sequences.has(row.sequence))
      sequences.add(row.sequence)
      check(Object.keys(row).length === (row.cancel === undefined ? 3 : 4))
      for (const key of row.cancel === undefined ? [row.submit] : [row.submit, row.cancel]) {
        check(typeof key === "string" && uuid.test(key) && !keys.has(key))
        keys.add(key)
      }
    }
    return rows
  } finally {
    closeSync(fd)
  }
}

export function createCheckpoint(path, scope) {
  const pending = new Map()
  function save(initial = false) {
    const data = JSON.stringify({ version: 1, scope, pending: [...pending.values()] })
    check(pending.size <= maxSlots && Buffer.byteLength(data) <= maxBytes)
    const file = initial ? path : `${path}.new`
    const fd = openSync(file, "wx", 0o600)
    try {
      writeFileSync(fd, data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (!initial) renameSync(file, path)
    const dir = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY)
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
  }
  save(true)
  return (project, sequence) => ({
    before(action, key) {
      if (action === "run.submit") {
        check(!pending.has(sequence))
        pending.set(sequence, { project, sequence, submit: key })
      } else {
        const row = pending.get(sequence)
        check(row && !row.cancel)
        row.cancel = key
      }
      save()
    },
    finish(action) {
      if (action === "run.cancel") delete pending.get(sequence).cancel
      else pending.delete(sequence)
      save()
    },
  })
}
