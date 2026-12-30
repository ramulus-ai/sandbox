// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac, randomUUID } from "node:crypto"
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

const maxBytes = 32768
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function check(ok) {
  if (!ok) throw new Error("Invalid standalone checkpoint or changed scope")
}

// Standalone servers all identify the administrator as "admin". Bind the
// exact snapshot to the original test credential without storing its bytes.
function encode(target, info, run, pending) {
  const { baseUrl, token, image, capacity } = target
  check(
    baseUrl &&
      token &&
      info.version === "v1" &&
      info.admin &&
      info.credentialId &&
      !info.projectId &&
      !info.volumeId &&
      info.network === "none" &&
      info.image === image &&
      info.limits.concurrent === capacity,
  )
  check(uuid.test(run) && pending.length <= capacity + 1) // Include the excess probe.
  const body = { version: 1, run, pending }
  const scope = createHmac("sha256", token)
    .update(
      JSON.stringify([
        baseUrl,
        image,
        capacity,
        info.isolation,
        info.credentialId,
        info.authzVersion,
        body,
      ]),
    )
    .digest("hex")
  return JSON.stringify({ ...body, scope })
}

export function readCheckpoint(path, target, info) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(s.isFile() && s.nlink === 1 && s.uid === process.getuid() && !(s.mode & 0o077))
    check(s.size > 0 && s.size <= maxBytes)
    const bytes = Buffer.alloc(s.size + 1)
    check(readSync(fd, bytes) === s.size)
    const text = bytes.toString("utf8", 0, s.size)
    const { run, pending } = JSON.parse(text)
    check(Array.isArray(pending) && text === encode(target, info, run, pending))
    const keys = new Set()
    let last = 0
    for (const row of pending) {
      check(Number.isSafeInteger(row.sequence) && row.sequence > last)
      last = row.sequence
      check(Object.keys(row).length === (row.cancel === undefined ? 2 : 3))
      for (const key of row.cancel === undefined ? [row.start] : [row.start, row.cancel]) {
        check(typeof key === "string" && uuid.test(key) && !keys.has(key))
        keys.add(key)
      }
    }
    return { run, pending }
  } finally {
    closeSync(fd)
  }
}

export function createCheckpoint(path, target, info, run) {
  const pending = new Map()
  let failed = false
  function save(initial = false) {
    // After any write or sync error keep the last published snapshot intact.
    // No other in-flight sample may resume dispatch with uncertain storage.
    check(!failed)
    failed = true
    const data = encode(target, info, run, [...pending.values()])
    check(Buffer.byteLength(data) <= maxBytes)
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
    failed = false
  }
  save(true)
  return (sequence) => ({
    before(action) {
      const key = randomUUID()
      if (action === "start") {
        check(!pending.has(sequence))
        pending.set(sequence, { sequence, start: key })
      } else {
        const row = pending.get(sequence)
        check(action === "cancel" && row && !row.cancel)
        row.cancel = key
      }
      save()
      return key
    },
    finish(action) {
      if (action === "cancel") delete pending.get(sequence).cancel
      else check(pending.delete(sequence))
      save()
    },
  })
}
