// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { registerHooks } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { withLedgerIndex } from "./ledger-index.mjs"
import { adjustments } from "./settlement.mjs"

const from = "2026-01-01T00:00:00.000Z"
const split = "2026-01-02T00:00:00.000Z"
const to = "2026-01-03T00:00:00.000Z"
const late = "2026-01-04T00:00:00.000Z"
const windows = [
  { from, to: split },
  { from: split, to },
]
const empty = { missing: 0, unexpected: 0, duplicates: 0 }

function entry(entryId, fields = {}) {
  return {
    entryId,
    resourceId: entryId,
    runId: "run",
    attemptId: "try",
    meter: "run_ms",
    rule: "rate",
    evidence: "receipt",
    startAt: from,
    endAt: to,
    recordedAt: to,
    units: 1,
    micros: 7,
    disposition: "confirmed",
    ...fields,
  }
}

function undo(e, fields = {}) {
  const { corrects, ...source } = e
  return {
    ...source,
    entryId: `undo-${e.entryId}`,
    evidence: "journal",
    disposition: "reversal",
    reverses: e.entryId,
    ...fields,
  }
}

function reject(entries, pattern, aliases = []) {
  assert.throws(
    () =>
      withLedgerIndex((index) => {
        for (const e of entries) index.add(e)
        for (const a of aliases) index.alias(a)
        index.finish(windows, () => assert.fail("invalid ledger emitted a posting"))
      }),
    pattern,
  )
}

test("importing the index does not load SQLite", async () => {
  const hooks = registerHooks({
    resolve(name, context, next) {
      assert.notEqual(name, "node:sqlite")
      return next(name, context)
    },
  })
  try {
    await import("./ledger-index.mjs?import-only")
  } finally {
    hooks.deregister()
  }
})

test("private indexes return synchronously and clean up even when a callback throws", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ledger-test-"))
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR"
  const previous = process.env[key]
  process.env[key] = home
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    rmSync(home, { recursive: true, force: true })
  })
  const result = {}
  const failed = new Error("interrupted")
  const stop = () => {
    throw failed
  }
  assert.equal(
    withLedgerIndex((outer) => {
      const [name] = readdirSync(home)
      if (process.platform !== "win32") assert.equal(statSync(join(home, name)).mode & 0o077, 0)
      outer.add(entry("same"))
      assert.throws(
        () =>
          withLedgerIndex((inner) => {
            inner.add(entry("same"))
            inner.finish(windows, stop)
          }),
        failed,
      )
      assert.deepEqual(readdirSync(home), [name])
      outer.expect(0, "same")
      outer.expect(1, "same")
      assert.deepEqual(
        outer.finish(windows, (e) => assert.deepEqual(e, entry("same"))),
        [empty, empty],
      )
      return result
    }),
    result,
  )
  assert.throws(() => withLedgerIndex(stop), failed)
  assert.throws(
    () =>
      withLedgerIndex((index) => {
        index.expect(1, "missing")
        index.finish(windows, () => {}, stop)
      }),
    failed,
  )
  reject([undo(entry("absent"))], /reversal/)
  assert.deepEqual(readdirSync(home), [])
})

test("v1 flags survive reordered ties, narrowed corrections and withdrawn replacements", () => {
  const unknown = entry("unknown", { disposition: "unknown", units: null, micros: null })
  const measured = {
    ...unknown,
    entryId: "measured",
    corrects: "unknown",
    rule: "revised",
    disposition: "confirmed",
    units: 0,
    micros: 0,
    endAt: split,
    recordedAt: late,
  }
  const pending = {
    ...measured,
    entryId: "pending",
    corrects: "measured",
    disposition: "unknown",
    micros: null,
  }
  const final = { ...measured, entryId: "final", corrects: "pending", startAt: split }
  const chain = [unknown, undo(unknown), measured, undo(measured), pending, undo(pending), final]
  for (const entries of [
    [unknown],
    [unknown, undo(unknown)],
    [unknown, undo(unknown), { ...measured, disposition: "rejected" }],
    chain.slice(0, 3),
    chain.slice(0, 4),
    chain.slice(0, 5),
    chain,
    [...chain, undo(final)],
    [...chain].reverse().map((e) => ({ ...e, recordedAt: late })),
  ]) {
    const { reversals, unresolved } = adjustments(new Map(entries.map((e) => [e.entryId, e])))
    withLedgerIndex((index) => {
      for (const e of entries) index.add(e)
      let count = 0
      index.finish(windows, (e, flags) => {
        assert.deepEqual(e, entries[count++])
        assert.deepEqual(flags, {
          reversed: reversals.has(e.entryId),
          unresolved: unresolved.has(e.entryId),
        })
      })
      assert.equal(count, entries.length)
    })
  }
})

test("inventory counts every overlapping posting and sends one difference per window, kind and ID", () => {
  const span = entry("span")
  const entries = [
    span,
    entry("left", { endAt: split, disposition: "rejected" }),
    entry("right", { startAt: split, disposition: "unknown", micros: null }),
    entry("start", { endAt: from }),
    entry("split", { startAt: split, endAt: split }),
    entry("end", { startAt: to, endAt: to }),
    undo(span, { recordedAt: late }),
  ]
  const inventory = [
    ["span", "left", "start", "retry", "ghost", "ghost", "ghost", "split", "span"],
    ["undo-span", "split", "right", "right", "left", "ghost", "right", "ghost"],
  ]
  function replay(onDifference) {
    return withLedgerIndex((index) => {
      for (const e of entries) index.add(e)
      index.alias({ entryId: "retry", canonicalId: "span", recordedAt: to })
      index.alias({ entryId: "retry-again", canonicalId: "span", recordedAt: late })
      for (const [i, ids] of inventory.entries()) for (const id of ids) index.expect(i, id)
      const seen = []
      const totals = index.finish(windows, (e) => seen.push(e), onDifference)
      assert.deepEqual(seen, entries)
      return totals
    })
  }
  const details = []
  const totals = replay((...args) => details.push(args))
  assert.deepEqual(totals, [
    { missing: 5, unexpected: 1, duplicates: 3 },
    { missing: 3, unexpected: 1, duplicates: 3 },
  ])
  assert.deepEqual(replay(), totals)
  assert.deepEqual(
    details.sort(),
    [
      [0, "missing", "retry", 1],
      [0, "missing", "ghost", 3],
      [0, "missing", "split", 1],
      [0, "unexpected", "undo-span", 1],
      [0, "duplicates", "span", 1],
      [0, "duplicates", "ghost", 2],
      [1, "missing", "left", 1],
      [1, "missing", "ghost", 2],
      [1, "unexpected", "span", 1],
      [1, "duplicates", "right", 2],
      [1, "duplicates", "ghost", 1],
    ].sort(),
  )
})

test("canonical identity, dimensions and delivery order are independent constraints", () => {
  const a = entry("a")
  const b = entry("b", { recordedAt: late })
  const retry = { entryId: "retry", canonicalId: "a", recordedAt: to }
  reject([a, a], /duplicate/)
  reject([a, { ...a, micros: 2 }], /duplicate/)
  reject([a, { ...a, entryId: "copy" }], /measurement/)
  reject([a, { ...a, entryId: "copy", disposition: "rejected" }], /measurement/)
  reject([b, a], /order/)
  for (const aliases of [
    [retry, retry],
    [retry, { ...retry, canonicalId: "b", recordedAt: late }],
    [{ ...retry, entryId: "a" }],
    [{ ...retry, entryId: "b" }],
    [{ ...retry, canonicalId: "absent" }],
    [{ ...retry, canonicalId: "b" }],
    [retry, { ...retry, entryId: "next", canonicalId: "retry" }],
    [{ ...retry, entryId: "later", recordedAt: late }, retry],
  ])
    reject([a, b], /delivery|canonical/, aliases)
  reject([a, undo(a)], /delivery/, [{ ...retry, canonicalId: "undo-a" }])
  reject([a, undo(a, { reverses: "retry" })], /reversal/, [retry])
  assert.throws(() => withLedgerIndex((index) => index.expect(2, "a")), /window/)
})

test("only exact, single reversals and properly linked replacements are accepted", () => {
  const a = entry("a", { micros: Number.MAX_SAFE_INTEGER })
  const reverse = undo(a)
  const replacement = { ...a, entryId: "b", corrects: "a" }
  for (const change of [
    { reverses: "missing" },
    { reverses: undefined },
    { corrects: "a" },
    { rule: "other" },
    { units: 2 },
    { micros: Number.MAX_SAFE_INTEGER - 1 },
    { startAt: split },
    { endAt: split },
  ])
    reject([a, { ...reverse, ...change }], /reversal/)
  for (const key of ["resourceId", "runId", "attemptId", "meter"]) {
    const other = key === "meter" ? "wait_ms" : "other"
    reject([a, { ...reverse, [key]: other }], /reversal/)
    reject([a, reverse, { ...replacement, [key]: other }], /correction/)
  }
  reject([reverse, { ...a, recordedAt: late }], /reversal/)
  reject([{ ...a, reverses: "other" }], /reversal/)
  reject([a, reverse, undo(reverse)], /reversal/)
  reject([a, reverse, { ...reverse, entryId: "again" }], /reversal/)
  reject([a, replacement], /correction/)
  reject([a, reverse, { ...replacement, corrects: "undo-a" }], /correction/)
  reject([a, replacement, { ...reverse, recordedAt: late }], /correction/)
  reject([a, reverse, replacement, { ...replacement, entryId: "fork", endAt: split }], /correction/)
  reject([{ ...a, corrects: "a" }, reverse], /cyclic correction/)
  reject(
    [entry("other"), { ...a, corrects: "b" }, reverse, replacement, undo(replacement)],
    /cyclic correction/,
  )
})

test("long equal-time chains can span batches with reversals far from their targets", () => {
  const n = 6000
  function source(i) {
    return entry(`id-${i}`, {
      resourceId: "shared",
      ...(i > 0 && { corrects: `id-${i - 1}` }),
      ...(i < n && { disposition: "unknown", units: null, micros: null }),
    })
  }
  withLedgerIndex((index) => {
    for (let i = n - 1; i >= 0; i--) index.add(undo(source(i)))
    for (let i = n; i >= 0; i--) index.add(source(i))
    index.alias({ entryId: "retry", canonicalId: `id-${n}`, recordedAt: late })
    let seen = 0
    let reversed = 0
    const totals = index.finish(windows, (_e, flags) => {
      seen++
      if (flags.reversed) reversed++
      assert.equal(flags.unresolved, false)
    })
    assert.equal(seen, 2 * n + 1)
    assert.equal(reversed, n)
    const difference = { ...empty, unexpected: seen }
    assert.deepEqual(totals, [difference, difference])
  })
})
