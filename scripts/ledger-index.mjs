// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { measurementKey } from "./settlement.mjs"

// The reader validates individual records and file limits. Feed canonical
// postings, alternate deliveries and independent inventories in that order,
// then finish once. All callbacks run before the private index is closed.
export function withLedgerIndex(callback) {
  return withScratchDatabase((db) => callback(ledgerIndex(db)))
}

export function withScratchDatabase(callback) {
  // Keep the v1 import path independent of SQLite, including its runtime warnings.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite")
  const dir = mkdtempSync(join(tmpdir(), "sandbox-ledger-"))
  try {
    const db = new DatabaseSync(join(dir, "index.db"))
    try {
      db.exec(`
        PRAGMA synchronous = OFF;
        PRAGMA cache_size = -4096;
        PRAGMA mmap_size = 0;
        PRAGMA temp_store = FILE;
        BEGIN;
      `)
      return callback(db)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function ledgerIndex(db) {
  // One private transaction. Keep frequently updated counts separate from the
  // immutable postings. Aliases and inventory-only IDs have no posting.
  db.exec(`
    CREATE TABLE ids (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      first INTEGER DEFAULT 0, second INTEGER DEFAULT 0, measured INTEGER
    );
    CREATE TABLE postings (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE dimensions (key TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE adjustments (
      target TEXT PRIMARY KEY, reversal INTEGER, correction TEXT
    ) WITHOUT ROWID;
  `)
  const claim = db.prepare("INSERT INTO ids(id) VALUES (?) ON CONFLICT DO NOTHING")
  const post = db.prepare("INSERT INTO postings VALUES (?, ?)")
  const lookup = db.prepare("SELECT body FROM ids JOIN postings USING(seq) WHERE id = ?")
  const dimension = db.prepare("INSERT INTO dimensions VALUES (?) ON CONFLICT DO NOTHING")
  const [reverse, correct] = ["reversal", "correction"].map((column) =>
    db.prepare(`
      INSERT INTO adjustments(target, ${column}) VALUES (?, ?)
      ON CONFLICT(target) DO UPDATE SET ${column} = excluded.${column} WHERE ${column} IS NULL
    `),
  )
  const inventory = ["first", "second"].map((column) =>
    db.prepare(`
      INSERT INTO ids(id, ${column}) VALUES (?, 1)
      ON CONFLICT(id) DO UPDATE SET ${column} = ${column} + 1
    `),
  )

  let lastSource = ""
  let lastAlias = ""
  let inventoryStarted = false

  function reserve(id) {
    const { changes, lastInsertRowid } = claim.run(id)
    if (!changes) throw new Error("duplicate delivery ID")
    return lastInsertRowid
  }

  function add(e) {
    if (lastAlias || inventoryStarted || e.recordedAt < lastSource)
      throw new Error("out of order posting")
    const seq = reserve(e.entryId)
    if (e.disposition === "reversal") {
      if (e.reverses === undefined || e.corrects !== undefined) throw new Error("invalid reversal")
      if (!reverse.run(e.reverses, seq).changes) throw new Error("duplicate reversal")
    } else {
      if (e.reverses !== undefined) throw new Error("invalid reversal")
      // A correction's target is part of its dimension and is already unique.
      if (e.corrects !== undefined) {
        if (!correct.run(e.corrects, e.entryId).changes) throw new Error("duplicate correction")
      } else if (!dimension.run(measurementKey(e)).changes) {
        throw new Error("conflicting measurement")
      }
    }
    post.run(seq, JSON.stringify(e))
    lastSource = e.recordedAt
  }

  function alias({ entryId, canonicalId, recordedAt }) {
    if (inventoryStarted || recordedAt < lastAlias) throw new Error("out of order delivery")
    const row = lookup.get(canonicalId)
    if (!row) throw new Error("missing canonical posting")
    const source = JSON.parse(row.body)
    // Only measurements deduplicate by dimension in v1. A new delivery ID
    // for a reversal would reverse the same posting twice.
    if (recordedAt < source.recordedAt || source.disposition === "reversal")
      throw new Error("invalid alternate delivery")
    reserve(entryId)
    lastAlias = recordedAt
  }

  function expect(window, entryId) {
    if (window !== 0 && window !== 1) throw new Error("invalid inventory window")
    inventoryStarted = true
    inventory[window].run(entryId)
  }

  function finish(windows, onEntry, onDifference) {
    settle(db, lookup)
    db.exec("COMMIT")
    // One row per ID covers both windows, including absent postings. No
    // second pass is needed to emit the individual differences.
    const rows = db.prepare(`
      SELECT id, body, first, second, measured FROM ids LEFT JOIN postings USING(seq)
      WHERE body IS NOT NULL OR first OR second ORDER BY ids.seq
    `)
    const bounds = windows.map(({ from, to }) => [Date.parse(from), Date.parse(to)])
    const totals = windows.map(() => ({ missing: 0, unexpected: 0, duplicates: 0 }))
    function difference(window, kind, id, count) {
      totals[window][kind] += count
      onDifference?.(window, kind, id, count)
    }
    for (const { id, body, first, second, measured } of rows.iterate()) {
      const e = body === null ? null : JSON.parse(body)
      const start = e && Date.parse(e.startAt)
      const end = e && Date.parse(e.endAt)
      for (let i = 0; i < bounds.length; i++) {
        const [from, to] = bounds[i]
        const count = i === 0 ? first : second
        const actual = e && start < to && (start === end ? start >= from : end > from)
        if (count > 1) difference(i, "duplicates", id, count - 1)
        if (actual && !count) difference(i, "unexpected", id, 1)
        if (!actual && count) difference(i, "missing", id, count)
      }
      if (e)
        onEntry(e, { reversed: measured !== null, unresolved: e.disposition === "unknown" && !measured })
    }
    return totals
  }
  // The run auditor has an independent journal, not an invoice inventory.
  function visitPostings(onEntry) {
    if (inventoryStarted) throw new Error("unexpected invoice inventory")
    finish([], onEntry)
  }
  return { add, alias, expect, finish, visitPostings }
}

// Each target has at most one reversal and one replacement. A chain ends in
// either a bare reversal or a replacement with no further adjustments. Walk
// backwards from these ends once, even for out-of-order ties in recordedAt.
function settle(db, lookup) {
  let remaining = db.prepare("SELECT count(*) AS n FROM adjustments").get().n
  const ends = db.prepare(`
    SELECT a.target, a.correction FROM adjustments a
    LEFT JOIN adjustments next ON next.target = a.correction
    WHERE next.target IS NULL
  `)
  const pair = db.prepare(`
    SELECT ids.seq, original.body AS original, reversal.body AS reversal
    FROM adjustments a LEFT JOIN ids ON ids.id = a.target
    LEFT JOIN postings original ON original.seq = ids.seq
    LEFT JOIN postings reversal ON reversal.seq = a.reversal
    WHERE a.target = ?
  `)
  // NULL denotes an unreversed posting. For a reversed posting remember
  // whether the whole chain ends in a live confirmed measurement.
  const mark = db.prepare("UPDATE ids SET measured = ? WHERE seq = ?")
  for (const { target, correction } of ends.iterate()) {
    let next = correction === null ? null : JSON.parse(lookup.get(correction).body)
    const measured = next?.disposition === "confirmed"
    let id = target
    while (id !== undefined) {
      const row = pair.get(id)
      if (row.reversal === null) throw new Error("unreversed correction")
      if (row.original === null) throw new Error("orphan reversal")
      const original = JSON.parse(row.original)
      const reverse = JSON.parse(row.reversal)
      if (
        original.disposition === "reversal" ||
        reverse.rule !== original.rule ||
        reverse.recordedAt < original.recordedAt ||
        reverse.micros !== original.micros ||
        reverse.units !== original.units ||
        measurementKey(reverse) !== measurementKey({ ...original, corrects: undefined })
      )
        throw new Error("mismatched reversal")
      if (
        next &&
        (reverse.recordedAt > next.recordedAt ||
          ["resourceId", "runId", "attemptId", "meter"].some((key) => reverse[key] !== next[key]))
      )
        throw new Error("mismatched correction")
      mark.run(Number(measured), row.seq)
      remaining--
      next = original
      id = original.corrects
    }
  }
  if (remaining) throw new Error("cyclic correction")
}
