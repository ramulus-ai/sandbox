// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest"
import {
  admission,
  compareDeployment,
  computeCost,
  costWindow,
  type Entry,
  eligible,
  portion,
  reconcile,
} from "../src/index.ts"
import { approval, input, inventory, node, policy, validUntil } from "./fixtures.ts"

describe("shared admission", () => {
  const shared = { ...policy, isolation: "hardware" as const }
  const now = Date.parse("2026-04-12T00:00:00Z")
  it("requires separate reviews and two fault domains and settlement windows", () => {
    expect(() => admission(shared, [], null, now)).toThrow("shared_unverified")
    for (const patch of [
      { validUntil: "bad" },
      { cacheReview: "" },
      { keyRevocation: "" },
      { imageDigest: "untrusted" },
      { settlementWindows: ["first", "first"] as [string, string] },
      { failureDomains: ["a", "a"] },
      { unresolvedBlockers: 1 },
    ]) {
      expect(() => admission(shared, [], { ...approval, ...patch }, now)).toThrow("shared_unverified")
    }
    expect(() => admission(shared, ["isolation"], approval, now)).toThrow("admission_paused")
    expect(() => admission(shared, [], approval, now)).not.toThrow()
  })
  it("does not fall back to a container or accept self-reported isolation", () => {
    const caps = { ...inventory, runtime: "hardware" as const }
    expect(eligible(shared, node, caps, approval, now)).toBe(false)
    const approved = {
      ...node,
      hardware: {
        validUntil,
        hardwareIsolation: "vm",
        patchedHost: "patch",
        verifiedBoot: "boot",
        disposableKeys: "keys",
        vmDestruction: "cleanup",
        hardQuota: "limit",
        denyByDefault: "deny",
      },
    }
    expect(eligible(shared, approved, caps, approval, now)).toBe(true)
    expect(eligible(shared, approved, inventory, approval, now)).toBe(false)
    expect(eligible(shared, approved, { ...caps, defaultDeny: false }, approval, now)).toBe(false)
    expect(eligible(shared, approved, caps, approval, Date.parse(validUntil))).toBe(false)
    expect(eligible(shared, { ...approved, poolId: "other" }, caps, approval, now)).toBe(false)
  })
})

describe("integer accounting", () => {
  it("uses allocated CPU and memory without floating point rounding loss", () => {
    expect(computeCost(policy, input, 60000)).toEqual({ cpu: 6000, memory: 600, total: 6600 })
    expect(computeCost(policy, input, 1)).toEqual({ cpu: 1, memory: 1, total: 2 })
    expect(() =>
      computeCost({ ...policy, cpuSecondMicros: Number.MAX_SAFE_INTEGER }, input, 60000),
    ).toThrow("accounting_overflow")
    for (const units of [1, 97, Number.MAX_SAFE_INTEGER]) {
      expect(portion(units, 4, 9, 0, 6) + portion(units, 4, 9, 6, 12)).toBe(units)
    }
  })
  it("keeps long storage windows exact without widening prices or raw postings", () => {
    const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toISOString()
    const hours = Array.from(
      { length: 72 },
      (_, i): Entry => ({
        entryId: "disk-" + i,
        resourceId: "disk",
        meter: "volume_byte_ms",
        rule: "volume-v1",
        startAt: at(i),
        endAt: at(i + 1),
        recordedAt: at(i + 1),
        evidence: "sample-" + i,
        disposition: "confirmed",
        units: 2 ** 30 * 3600000,
        micros: 1,
      }),
    )
    const report = (from: number, to: number) => costWindow(hours, at(from), at(to), 1)
    expect(report(0, 2).units.volume_byte_ms).toBe(7730941132800000)
    expect(report(0, 72)).toMatchObject({
      units: { volume_byte_ms: "278313880780800000" },
      confirmedMicros: 72,
    })
    const [first] = hours
    if (!first) throw new Error("missing test interval")
    const point: Entry = {
      ...first,
      entryId: "tail",
      startAt: at(36),
      endAt: at(36),
      units: 1,
      micros: 0,
    }
    const all = costWindow([...hours, point], at(0), at(72), 1)
    expect(JSON.parse(JSON.stringify(all)).units.volume_byte_ms).toBe("278313880780800001")
    const second = costWindow([...hours, point], at(36), at(72), 1)
    expect(second.units.volume_byte_ms).toBe("139156940390400001")
    const total = (row: ReturnType<typeof report>) => BigInt(row.units.volume_byte_ms ?? 0)
    expect(total(report(0, 36)) + total(second)).toBe(total(all))
    expect(() => costWindow([{ ...point, units: 2 ** 53 }], at(0), at(72), 1)).toThrow(
      "accounting_overflow",
    )
    expect(() =>
      costWindow(
        hours.map((e) => ({ ...e, meter: "run_ms" })),
        at(0),
        at(72),
        1,
      ),
    ).toThrow("accounting_overflow")
    expect(() =>
      costWindow(
        hours.map((e) => ({ ...e, micros: Number.MAX_SAFE_INTEGER })),
        at(0),
        at(72),
        1,
      ),
    ).toThrow("accounting_overflow")
  })
  it("replays two windows, including late, rejected, reversed and unknown costs", () => {
    const a = "2026-04-01T00:00:00Z",
      b = "2026-04-02T00:00:00Z",
      c = "2026-04-03T00:00:00Z"
    const sample: Entry = {
      entryId: "storage",
      resourceId: "v",
      meter: "volume_byte_ms",
      units: 100,
      micros: 5,
      startAt: a,
      endAt: c,
      rule: "r1",
      evidence: "proof",
      recordedAt: c,
      disposition: "confirmed",
    }
    const entries: Entry[] = [
      sample,
      { ...sample, entryId: "undo", reverses: "storage", disposition: "reversal" },
      { ...sample, entryId: "fixed", meter: "snapshot_byte_ms", micros: 7 },
      { ...sample, entryId: "rejected", disposition: "rejected" },
      { ...sample, entryId: "pending", disposition: "unknown", micros: null, units: null, startAt: b },
    ]
    const first = costWindow(entries, a, b, 0)
    const second = costWindow(entries, b, c, 1)
    expect(first.confirmedMicros + second.confirmedMicros).toBe(7)
    expect(first.rejectedMicros + second.rejectedMicros).toBe(5)
    expect(first.costPerSuccessMicros).toBeNull()
    expect(second.costPerSuccessMicros).toBe(4)
    expect(first.late).toContain("storage")
    const result = reconcile([
      {
        window: first,
        infrastructureMicros: 3,
        expectedRejectedMicros: 2,
        expectedEntries: first.sourceIds,
      },
      {
        window: second,
        infrastructureMicros: 5,
        expectedRejectedMicros: 3,
        expectedEntries: [...second.sourceIds, "missing"],
      },
    ])
    expect(result[0]?.balanced).toBe(true)
    expect(result[1]).toMatchObject({
      missing: ["missing"],
      differenceMicros: -1,
      rejectedDifferenceMicros: 0,
      unknown: ["pending"],
      balanced: false,
    })
  })
  it("requires a separate rejected total for each window, including zero", () => {
    const a = "2026-04-01T00:00:00Z",
      b = "2026-04-02T00:00:00Z",
      c = "2026-04-03T00:00:00Z"
    const first = { window: costWindow([], a, b, 0), infrastructureMicros: 0, expectedEntries: [] }
    const second = { ...first, window: costWindow([], b, c, 0), expectedRejectedMicros: 0 }
    const result = reconcile([first, second])
    expect(result[0]).toMatchObject({ balanced: false, rejectedDifferenceMicros: null })
    expect(result[1]).toMatchObject({ balanced: true, rejectedDifferenceMicros: 0 })
    expect(reconcile([{ ...first, expectedRejectedMicros: 1 }, second])[0]).toMatchObject({
      differenceMicros: 0,
      rejectedDifferenceMicros: -1,
      balanced: false,
    })
    for (const expectedRejectedMicros of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => reconcile([{ ...first, expectedRejectedMicros }, second])).toThrow("invalid_total")
    }
  })
  it("compares equal workloads under explicit synthetic load assumptions", () => {
    const common = {
      runs: 1000,
      successes: 950,
      coldStartMs: 500,
      queueMs: 40,
      activeWorkspaceDays: 250,
      operationsMs: 3600000,
    }
    for (const utilization of [0.1, 0.5, 1]) {
      const result = compareDeployment(
        { ...common, utilization, fixedMicros: 500, variableMicros: 1000 * utilization },
        { ...common, utilization, fixedMicros: 0, variableMicros: 2000 * utilization },
      )
      expect(result.breakEvenUtilization).toBe(0.5)
      expect(result.owned.grossMargin).toBeNull()
      expect(result.owned.hoursPerThousand).toBe(1)
    }
  })
})
