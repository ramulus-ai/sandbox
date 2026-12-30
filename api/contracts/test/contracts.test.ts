// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import * as c from "../src/index.js"

const fixture = JSON.parse(readFileSync(new URL("../samples/v1.json", import.meta.url), "utf8"))
describe("v1 shared compatibility vectors", () => {
  it("accepts baseline data and removes unfamiliar fields only on responses", () => {
    const info = c.infoSchema.parse(fixture.info)
    expect(info).not.toHaveProperty("future")
    expect(info.features).toContain("future-feature")
    expect(c.jobRequest.parse(fixture.request)).toEqual(fixture.request)
    expect(c.jobSchema.parse(fixture.job)).toEqual(fixture.job)
    expect(c.operationSchema.parse(fixture.operation)).toEqual(fixture.operation)
    expect(c.errorSchema.parse(fixture.problem)).toEqual(fixture.problem)
    expect(c.terminalSchema.parse(fixture.terminal)).toEqual(fixture.terminal)
    const volume = c.volumeSchema.parse(fixture.futureVolume)
    expect(volume).not.toHaveProperty("unknown")
    expect(volume.state).toBe("future")
    expect(c.volumeState.safeParse(volume.state).success).toBe(false)
    for (const invalid of fixture.invalid) expect(c.jobRequest.safeParse(invalid).success).toBe(false)
    for (const { size, allowed } of fixture.uploads) expect(size <= c.uploadLimit).toBe(allowed)
  })
  it("validates names, UTF-8 input, file depth, ETags, and safe integer counts", () => {
    expect(c.nameSchema.safeParse("字".repeat(40)).success).toBe(true)
    expect(c.nameSchema.safeParse("字".repeat(41)).success).toBe(false)
    expect(c.terminalRequest.safeParse({ input: `${"字".repeat(1365)}\n` }).success).toBe(true)
    for (const input of ["\0", "\ud800", "字".repeat(1366)])
      expect(c.terminalRequest.safeParse({ input }).success).toBe(false)
    expect(c.filePath.parse("src/文 #?.ts")).toBe("src/文 #?.ts")
    for (const invalid of [
      "",
      ".",
      "../test",
      "/file",
      "dir/",
      "a\\b",
      "z:",
      "a//b",
      `${"d/".repeat(64)}x`,
      "a".repeat(256),
    ])
      expect(c.filePath.safeParse(invalid).success).toBe(false)
    for (const invalid of ["*", 'W/"tag"', '"a","b"', '"a"\r\n'])
      expect(c.etagSchema.safeParse(invalid).success).toBe(false)
    expect(c.etagSchema.parse('"rev-1"')).toBe('"rev-1"')
    expect(c.count.safeParse(2 ** 53).success).toBe(false)
    expect(c.compareRevision("9007199254740993", "9007199254740992")).toBeGreaterThan(0)
    expect(c.compareRevision("100", "99")).toBeGreaterThan(0)
  })
  it("rejects non-negotiated template inputs, invalid sessions and malformed errors", () => {
    expect(
      c.templateRequest.safeParse({ templateId: "v", version: "1", volumeId: "v", command: ["build"] })
        .success,
    ).toBe(false)
    expect(c.sizeRequest.safeParse({ cols: 0, rows: 20 }).success).toBe(false)
    expect(c.errorSchema.safeParse({ error: { message: "untyped" } }).success).toBe(false)
    expect(c.infoSchema.safeParse({ ...fixture.info, version: "v2" }).success).toBe(false)
    expect(c.terminalSchema.safeParse({ ...fixture.terminal, data: "!" }).success).toBe(false)
  })
})
