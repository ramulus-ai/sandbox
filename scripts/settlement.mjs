// SPDX-License-Identifier: AGPL-3.0-only

// Both the raw replay and the offline review validate the canonical postings.
// The corrected observation can narrow an interval whose duration was unknown.
function resource(e) {
  return [e.resourceId, e.runId, e.attemptId, e.meter]
}

export function measurementKey(e) {
  return JSON.stringify([...resource(e), e.startAt, e.endAt, e.corrects])
}

export function adjustments(canonical) {
  const reversals = new Map()
  const corrections = new Set()
  for (const e of canonical.values()) {
    if (e.disposition !== "reversal") {
      if (e.reverses !== undefined) throw new Error("invalid reversal")
      continue
    }
    const original = canonical.get(e.reverses)
    if (
      !original ||
      original.disposition === "reversal" ||
      e.corrects !== undefined ||
      reversals.has(e.reverses) ||
      e.rule !== original.rule ||
      e.recordedAt < original.recordedAt ||
      e.micros !== original.micros ||
      e.units !== original.units ||
      measurementKey(e) !== measurementKey({ ...original, corrects: undefined })
    )
      throw new Error("orphan or mismatched reversal")
    reversals.set(e.reverses, e)
  }
  for (const e of canonical.values()) {
    if (e.corrects === undefined) continue
    const reverse = reversals.get(e.corrects)
    if (
      !reverse ||
      reverse.recordedAt > e.recordedAt ||
      corrections.has(e.corrects) ||
      JSON.stringify(resource(reverse)) !== JSON.stringify(resource(e))
    )
      throw new Error("unreversed or mismatched correction")
    corrections.add(e.corrects)
  }

  // Each posting has at most one successor. Walk back from each chain's end
  // once. A cycle has no end, even when all posting times are identical.
  const unresolved = new Set()
  let visited = 0
  for (const last of canonical.values()) {
    if (corrections.has(last.entryId)) continue
    const measured = last.disposition === "confirmed" && !reversals.has(last.entryId)
    for (let e = last; e; e = canonical.get(e.corrects)) {
      visited++
      if (e.disposition === "unknown" && !measured) unresolved.add(e.entryId)
    }
  }
  if (visited !== canonical.size) throw new Error("cyclic correction")
  return { reversals, unresolved }
}
