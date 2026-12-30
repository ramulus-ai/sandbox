// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { loadLocale } from "@sandbox/i18n"
import type { RunView } from "@sandbox/sdk"
import { cleanup, render, screen } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { LocaleContext } from "../../model/locale.tsx"
import { QueueReason, RunTimes } from "./RunTimes.tsx"

const run: RunView = {
  projectId: "project",
  runId: "run",
  operationId: "op",
  revision: "1",
  state: "queued",
  createdAt: "2026-01-01T01:00:00+01:00",
  deadline: "2026-01-01T00:00:30Z",
  cleanup: false,
}
const startedAt = "2026-01-01T00:00:00.045Z"
const finishedAt = "2026-01-01T00:00:03.245Z"
afterEach(cleanup)

async function mount(lang: "en" | "zh-CN", value: RunView) {
  const locale = await loadLocale(lang)
  const tree = (current: RunView) => (
    <StrictMode>
      <LocaleContext.Provider
        value={{ ...locale, theme: "system", chooseTheme: vi.fn(), chooseLanguage: vi.fn() }}
      >
        <QueueReason run={current} />
        <RunTimes run={current} />
      </LocaleContext.Provider>
    </StrictMode>
  )
  const view = render(tree(value))
  return (current: RunView) => view.rerender(tree(current))
}
test("only completed intervals are shown as a queued run starts and finishes", async () => {
  const change = await mount("en", run)
  expect(document.querySelector("dl")).toBeNull()
  change({ ...run, state: "running", startedAt })
  expect(screen.getByText("45 ms")).toBeTruthy()
  expect(screen.queryByText("Execution")).toBeNull()
  change({ ...run, state: "succeeded", startedAt, finishedAt, cleanup: true })
  expect(screen.getByText("Queue")).toBeTruthy()
  expect(screen.getByText("Execution")).toBeTruthy()
  expect(screen.getByText("3.2 s")).toBeTruthy()
  change({ ...run, state: "interrupted", startedAt, finishedAt, reason: "unknown_duration" })
  expect(screen.queryByText("3.2 s")).toBeNull()
  expect(screen.getByText("Duration unconfirmed")).toBeTruthy()
})
test("unstarted cancellations and queue expiry never imply execution", async () => {
  const change = await mount("zh-CN", run)
  for (const [state, reason] of [
    ["canceled", "canceled_before_dispatch"],
    ["timed_out", "queue_expired"],
  ] as const) {
    change({ ...run, state, reason, finishedAt, cleanup: true })
    expect(screen.getByText("排队")).toBeTruthy()
    expect(screen.getByText("3.2 秒")).toBeTruthy()
    expect(screen.queryByText("执行")).toBeNull()
  }
  change({ ...run, state: "failed", startedAt, finishedAt: run.createdAt })
  expect(screen.getByText("45 毫秒")).toBeTruthy()
  expect(screen.queryByText("执行")).toBeNull()
  change({ ...run, state: "canceled", reason: "canceled_before_dispatch", finishedAt: run.createdAt })
  expect(screen.getByText("0 毫秒")).toBeTruthy()
})

test("placement hints show the precise deadline, localize fallback and clear on assignment", async () => {
  const change = await mount("zh-CN", { ...run, reason: "no_available_nodes" })
  expect(screen.getByText("暂无可用节点")).toBeTruthy()
  expect(document.querySelector("time")?.dateTime).toBe(run.deadline)
  for (const [reason, phrase] of [
    ["no_compatible_nodes", "没有匹配此任务的节点"],
    ["project_concurrency", "项目并发数已达上限"],
    ["waiting_for_capacity", "等待空闲执行位"],
    ["constructor", "等待分配节点"],
  ] as const) {
    change({ ...run, reason })
    expect(screen.getByText(phrase)).toBeTruthy()
  }
  change({ ...run, state: "assigned" })
  expect(screen.queryByText("等待分配节点")).toBeNull()
  expect(document.querySelector("time")).toBeNull()
})
