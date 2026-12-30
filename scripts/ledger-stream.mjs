// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { join } from "node:path"
import { withLedgerIndex } from "./ledger-index.mjs"

export function check(condition, problem) {
  if (!condition) throw new Error(problem)
}
export function integer(value, path, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(
    Number.isSafeInteger(value) && value >= min && value <= max,
    `${path} must be a safe integer in [${min}, ${max}]`,
  )
}
export function fields(obj, path, required, optional = []) {
  check(obj !== null && typeof obj === "object" && !Array.isArray(obj), `${path} must be an object`)
  for (const key of required) check(Object.hasOwn(obj, key), `missing ${path}.${key}`)
  check(
    Object.keys(obj).every((key) => required.includes(key) || optional.includes(key)),
    `unexpected field in ${path}`,
  )
}
export function id(value, path) {
  check(typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value), `invalid ID at ${path}`)
}
export function rows(value, path, min = 0, max = 50000) {
  check(
    Array.isArray(value) && value.length >= min && value.length <= max,
    `invalid array length at ${path}`,
  )
}
export function instant(value, path) {
  const time = Date.parse(value)
  check(
    typeof value === "string" && Number.isFinite(time) && new Date(time).toISOString() === value,
    `${path} requires UTC ISO milliseconds`,
  )
  return time
}
export function posting(e, p, from, to, meters) {
  fields(
    e,
    p,
    [
      "entryId",
      "resourceId",
      "meter",
      "rule",
      "evidence",
      "startAt",
      "endAt",
      "recordedAt",
      "units",
      "micros",
      "disposition",
    ],
    ["runId", "attemptId", "corrects", "reverses"],
  )
  for (const k of [
    "entryId",
    "resourceId",
    "rule",
    "evidence",
    "runId",
    "attemptId",
    "corrects",
    "reverses",
  ])
    if (k in e) id(e[k], `${p}.${k}`)
  check(meters.includes(e.meter) && (!e.attemptId || e.runId), `invalid meter or attempt at ${p}`)
  const start = instant(e.startAt, p),
    end = instant(e.endAt, p)
  instant(e.recordedAt, p)
  check(
    start <= end && start < to && (end === start ? start >= from : end > from),
    `invalid or unrelated interval at ${p}`,
  )
  check(
    ["confirmed", "rejected", "unknown", "reversal"].includes(e.disposition),
    `invalid disposition at ${p}`,
  )
  const reverse = e.disposition === "reversal"
  check(reverse === Boolean(e.reverses) && !(reverse && e.corrects), `invalid reversal at ${p}`)
  if (e.units !== null) integer(e.units, `${p}.units`)
  if (e.micros !== null) integer(e.micros, `${p}.micros`)
  if (!reverse)
    check(
      e.disposition === "unknown" ? e.micros === null : e.micros !== null && e.units !== null,
      `invalid amount at ${p}`,
    )
  return reverse
}

// Read a frozen, bounded regular file once. Compare canonical UTF-8 bytes so
// duplicate members, lossy numbers, malformed text and truncated lines fail.
function readLines(path, visit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd)
    check(
      before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= 2 ** 31,
      "invalid stream file",
    )
    const digest = createHash("sha256")
    const buf = Buffer.alloc(128 * 1024 + 4096)
    const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    let pending = 0,
      bytes = 0,
      lines = 0
    while (true) {
      const n = readSync(fd, buf, pending, buf.length - pending, null)
      if (!n) break
      bytes += n
      check(bytes <= before.size, "stream grew while reading")
      const end = pending + n
      digest.update(buf.subarray(pending, end))
      let start = 0
      for (;;) {
        const lf = buf.indexOf(10, start)
        if (lf < 0 || lf >= end) break
        check(lf > start && lf - start < 4096, "invalid stream row size")
        let row
        try {
          const s = decode.decode(buf.subarray(start, lf))
          row = JSON.parse(s)
          if (!row || Array.isArray(row) || typeof row !== "object" || s !== JSON.stringify(row))
            throw new Error()
        } catch {
          throw new Error(`invalid compact JSON on line ${lines + 1}`)
        }
        visit(row, ++lines)
        start = lf + 1
      }
      pending = end - start
      check(pending < 4096, "stream row too long")
      if (pending) buf.copy(buf, 0, start, end)
    }
    const after = fstatSync(fd)
    check(
      !pending &&
        bytes === before.size &&
        bytes === after.size &&
        before.ctimeMs === after.ctimeMs &&
        after.nlink === 1,
      "incomplete or changed stream",
    )
    return { bytes, lines, sha256: digest.digest("hex") }
  } finally {
    closeSync(fd)
  }
}

const scope = ["deploymentId", "organizationId", "projectId", "poolId"]
const limit = 2_000_000
function header(row, expected, ledger) {
  fields(row, "header", ["format", ...scope, "windows", ...(ledger ? ["readAt"] : [])])
  check(row.format === (ledger ? "sandbox.ledger.v2" : "sandbox.inventory.v1"), "invalid stream header")
  for (const key of scope) {
    id(row[key], key)
    check(row[key] === expected[key], "stream scope mismatch")
  }
  rows(row.windows, "windows", 2, 2)
  for (const [i, w] of row.windows.entries()) {
    const want = expected.windows[i]
    fields(w, "window", ["from", "to", ledger ? "successes" : "inventoryRef"])
    check(w.from === want.from && w.to === want.to, "stream window mismatch")
    if (ledger) integer(w.successes, "window successes")
    else {
      id(w.inventoryRef, "inventoryRef")
      check(w.inventoryRef === want.inventoryRef, "stream inventory mismatch")
    }
  }
  if (ledger) instant(row.readAt, "readAt")
}

function capture(file, expected, meters, index) {
  const { windows } = expected
  const from = instant(windows[0].from, "from"),
    to = instant(windows[1].to, "to")
  check(
    from < instant(windows[0].to, "split") &&
      windows[0].to === windows[1].from &&
      Date.parse(windows[1].from) < to,
    "noncontiguous windows",
  )
  let first,
    sources = 0,
    duplicates = 0,
    ended = false,
    previous = ""
  const ledger = readLines(file, (row, n) => {
    if (n === 1) {
      header(row, expected, true)
      first = row
      return
    }
    check(!ended, "data after ledger trailer")
    if (Object.hasOwn(row, "sources")) {
      fields(row, "trailer", ["sources", "duplicates"])
      check(row.sources === sources && row.duplicates === duplicates, "ledger count mismatch")
      ended = true
      return
    }
    check(sources + duplicates < limit, "too many ledger deliveries")
    if (Object.hasOwn(row, "canonicalId")) {
      fields(row, "alias", ["canonicalId", "entryId", "recordedAt"])
      id(row.canonicalId, "canonicalId")
      id(row.entryId, "entryId")
      instant(row.recordedAt, "recordedAt")
      if (!duplicates) previous = ""
      index.alias(row)
      duplicates++
    } else {
      check(!duplicates, "posting after alias")
      posting(row, `posting ${n}`, from, to, meters)
      index.add(row)
      sources++
    }
    check(previous <= row.recordedAt && row.recordedAt <= first.readAt, "out of order or future posting")
    previous = row.recordedAt
  })
  check(ended, "missing ledger trailer")
  return { ledger, sources, duplicates, header: first }
}

// A run journal can independently check allocation postings without supplier
// files. It cannot stand in for the separate invoice comparison.
export function replayLedger(file, expected, meters, visit) {
  return withLedgerIndex((index) => {
    const data = capture(file, expected, meters, index)
    index.visitPostings(visit)
    return data
  })
}

// Both verification and comparison rebuild the index from the two originals.
// Only the three small windows, counts and file digests survive a replay.
export function replayStreams(dir, expected, meters, visit, onDifference) {
  check(lstatSync(dir).isDirectory(), "expected a stream directory")
  const { windows } = expected
  return withLedgerIndex((index) => {
    const data = capture(join(dir, "ledger.ndjson"), expected, meters, index)
    const { ledger, sources, duplicates, header: first } = data
    let ended = false
    const counts = [0, 0]
    const inventory = readLines(join(dir, "inventory.ndjson"), (row, n) => {
      if (n === 1) return header(row, expected, false)
      check(!ended, "data after inventory trailer")
      if (Object.hasOwn(row, "expected")) {
        fields(row, "inventory trailer", ["expected"])
        rows(row.expected, "expected", 2, 2)
        check(
          counts.every((n, i) => row.expected[i] === n),
          "inventory count mismatch",
        )
        ended = true
        return
      }
      fields(row, "inventory", ["window", "entryId"])
      integer(row.window, "window", 0, 1)
      id(row.entryId, "entryId")
      check(++counts[row.window] <= limit, "too many inventory rows")
      index.expect(row.window, row.entryId)
    })
    check(ended, "missing inventory trailer")
    const differences = index.finish(windows, visit, onDifference)
    return { files: { ledger, inventory }, sources, duplicates, counts, header: first, differences }
  })
}
