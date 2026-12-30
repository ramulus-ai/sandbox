// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "vitest"
import { changedLines, decode, entries } from "../features/files/tree.ts"
import { jobLink, parseRoute, tier, workspace } from "./routes.ts"

test("typed deep links reject path traversal, control characters and malformed encoding", () => {
  expect(parseRoute(workspace("folder", "runs"))).toEqual({
    page: "workspaces",
    workspace: "folder",
    view: "runs",
  })
  expect(parseRoute(jobLink("job_1")).job).toBe("job_1")
  for (const bad of [
    "#/w/%2f/files",
    "#/jobs/..",
    "#/jobs/%00",
    "#/jobs/%",
    "file",
    "#/w/secret",
    "#/jobs/a/b",
    "#/w/a/files?secret",
  ])
    expect(parseRoute(bad)).toEqual({ page: "workspaces", invalid: true })
})
test.each([
  [719, 800, "mobile"],
  [720, 800, "sheet"],
  [859, 800, "sheet"],
  [860, 800, "dock"],
  [1039, 800, "dock"],
  [1040, 800, "wide"],
  [900, 500, "mobile"],
  [901, 500, "dock"],
  [900, 501, "dock"],
] as const)("layout at %i x %i", (w, h, expected) => expect(tier(w, h)).toBe(expected))
test.each([200, 201, 10000])("nested virtual directory of %i rows retains original entries", (n) => {
  const files = Array.from({ length: n }, (_, i) => ({ path: "dir/a" + i + ".ts", size: i }))
  expect(entries(files, "", "")).toHaveLength(1)
  expect(entries(files, "dir", "")).toHaveLength(n)
  expect(entries(files, "", "a10.ts")[0]?.file).toBe(files[10])
})
test("UTF-8 preview preserves BOM, rejects binary data and enforces the byte cap", async () => {
  expect(await decode(new Blob(["\uFEFF你好"]))).toBe("\uFEFF你好")
  expect(await decode(new Blob([new Uint8Array([255])]))).toBeUndefined()
  expect(await decode(new Blob(["a\0b"]))).toBeUndefined()
  expect(await decode(new Blob([" ".repeat(524288)]))).toHaveLength(524288)
  expect(await decode(new Blob([" ".repeat(524289)]))).toBeUndefined()
})
test("conflict differences keep line numbers and trailing empty lines", () => {
  expect(changedLines("a\nb\nc\n", "a\nd\nc\n")).toEqual({ line: 2, removed: ["b"], added: ["d"] })
})

import { interval } from "../features/team/Costs.tsx"

test("cost windows use whole UTC days including a leap day", () => {
  const range = new URLSearchParams(interval("2024-02-28", "2024-02-29"))
  expect(range.get("to")).toBe("2024-03-01T00:00:00.000Z")
  expect(interval("2024-02-28", "2024-02-27")).toBeUndefined()
  expect(interval("2024-01-01", "2025-01-01")).toBeUndefined()
})
