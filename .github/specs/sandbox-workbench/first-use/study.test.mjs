// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { test } from "node:test"
import "./study.js"

const { start, summary, check, seconds, elapsed } = globalThis.sandboxFirstUse
const row = (slot = 1) => ({
  slot,
  architecture: "arm64",
  assisted: false,
  stages: [100000, 254000, 300000],
  elapsed: 300000,
  image: 400000,
  pairing: 64000,
  approval: 61000,
  failure: 64000,
})
const group = (mode = "observed") => ({ ...start(mode), records: [1, 2, 3, 4, 5].map(row) })

test("the exact five-minute limit counts without discounting retries or approvals", () => {
  assert(check(row(), 1))
  assert(!check({ ...row(), elapsed: 300001, stages: [1, 2, 300001] }, 1))
})
test("assistance or a missing receipt never counts", () => {
  assert(!check({ ...row(), assisted: true }, 1))
  for (const stages of [[], [100000], [100000, 254000]]) assert(!check({ ...row(), stages }, 1))
})
test("require exactly five records, keep failures, and evaluate only an observed cohort", () => {
  const cohort = group()
  cohort.records[4].stages = []
  assert.deepEqual(summary(cohort), { qualified: 4, complete: true, met: true })
  cohort.records[1].assisted = true
  assert.deepEqual(summary(cohort), { qualified: 3, complete: true, met: false })
  assert.equal(summary(group("practice")).met, null)
  const partial = group()
  partial.records.pop()
  assert.deepEqual(summary(partial), { qualified: 4, complete: false, met: null })
  assert.equal(summary(start("observed")).met, null)
})
test("round-trip without scores, personal fields, or mode conversion", () => {
  const g = group("practice")
  g.records[1].architecture = "amd64"
  assert.deepEqual(summary(JSON.parse(JSON.stringify(g))), summary(g))
  assert.equal(summary(g).met, null)
  for (const bad of [
    { schema: 2 },
    { source: "other" },
    { source: "89285df43fa8a9a63284c30c810c13091115d8984b3bcde2a39f35ea98ab98af" },
    { source: "17ddac4b9ab3bc78ddc047d8d76a2918c2070d58b7ed4b81d6c2ee81ca74e75f" },
    { source: "fc319ceccdf66b7b4055ed21f7e28061183b3204262b7a7aa68af6c92e3dcc4e" },
    { source: "4d46a91df5ca035488b50f598231f57f8b1924836a564f61c5d2261ccc153bc3" },
    { source: "b40e1dad40407dd37f2558f6ab38dfc9aa82f8060245068d93e4f56ecfe5fd9f" },
    { source: "196f817b1b866921e26d54acdd3173af0ed45198efed45483abf070325ab569e" },
    { source: "3dfbacbd80672b60e8c4a566f8d184bf00bdcbe9146090135a7ff8a80abd9cf8" },
    { mode: "trial" },
    { met: true },
    { records: null },
    { records: [...g.records, row(6)] },
    { records: [row(), row()] },
    { records: [{ ...row(), name: "test" }] },
  ]) {
    assert.throws(() => summary({ ...g, ...bad }))
  }
})
test("reject inconsistent, out-of-order, unsafe, or extra fields", () => {
  for (const bad of [
    { slot: 2 },
    { architecture: "linux" },
    { elapsed: 0 },
    { elapsed: 301000 },
    { image: -1 },
    { pairing: 300001 },
    { approval: 64001 },
    { failure: 300001 },
    { failure: Infinity },
    { image: 0.1 },
    { assisted: 0 },
    { stages: null },
    { stages: [1, 2, 3, 4] },
    { stages: [0] },
    { stages: [1, 1] },
    { stages: [3, 2] },
    { stages: [300001] },
    { note: "extra" },
  ]) {
    assert.throws(() => check({ ...row(), ...bad }, 1))
  }
})
test("parse seconds exactly to millisecond resolution", () => {
  assert.equal(seconds("0"), 0)
  assert.equal(seconds("1.001"), 1001)
  assert.equal(seconds("300.001"), 300001)
  for (const bad of ["-1", "1e5", "3.3333", "", " 1", "9999999999999999999999"])
    assert.throws(() => seconds(bad))
})
test("a suspended tab or a backwards wall clock does not shorten the trial", () => {
  const begin = { mono: 500, wall: 1000 }
  assert.equal(elapsed(begin, { mono: 502, wall: 301001 }), 300001)
  assert.equal(elapsed(begin, { mono: 300500.2, wall: 100 }), 300001)
})
