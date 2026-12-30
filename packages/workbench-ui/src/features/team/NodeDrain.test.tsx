// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { loadLocale } from "@sandbox/i18n"
import type { NodeView } from "@sandbox/sdk"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ComponentProps } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { LocaleContext } from "../../model/locale.tsx"
import { Disconnected } from "../../ui/Controls.tsx"
import { teamClient } from "./api.ts"
import { NodeDrain } from "./NodeDrain.tsx"

const en = await loadLocale("en")
const zh = await loadLocale("zh-CN")
const node: NodeView = {
  nodeId: "pool:worker",
  state: "ready",
  revision: "9007199254740993",
  active: 2,
  capacity: 4,
}
const snapshot = { ...node, runIds: ["recent", "older-than-history"] }
const drained = { ...node, revision: "9007199254740994", state: "draining" }
const path = "/v2/projects/team/nodes/pool%3Aworker"
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name })
const confirm = () => button(en.t("confirm"))
const refresh = () => fireEvent.click(button(en.t("refresh")))
const denied = (code: string, status = 403) => Response.json({ error: { code } }, { status })

function mount(send: typeof fetch, selected = node, locale = en) {
  const track = vi.fn()
  const close = vi.fn()
  const reload = vi.fn()
  const api = teamClient(
    { fetch: send },
    { authenticated: true, providers: [], csrfToken: "test" },
    vi.fn(),
    "team",
    track,
  )
  const preferences = {
    ...locale,
    theme: "system" as const,
    chooseLanguage: vi.fn(),
    chooseTheme: vi.fn(),
  }
  const tree = (props: Partial<ComponentProps<typeof NodeDrain>>, offline = false) => (
    <LocaleContext.Provider value={preferences}>
      <Disconnected.Provider value={offline}>
        <NodeDrain
          node={selected}
          current={selected}
          api={api}
          disabled={false}
          close={close}
          reload={reload}
          {...props}
        />
      </Disconnected.Provider>
    </LocaleContext.Provider>
  )
  const view = render(tree({}))
  return {
    close,
    reload,
    track,
    update: (...args: Parameters<typeof tree>) => view.rerender(tree(...args)),
    unmount: view.unmount,
  }
}

function deferred() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

afterEach(cleanup)

test("the full 10,000-run impact is navigable locally with one bounded page in the dialog", async () => {
  const full = { ...node, capacity: 10000, active: 10000 }
  const runIds = Array.from({ length: full.active }, (_, i) => `run-${i + 1}`)
  runIds[9999] = "z".repeat(128)
  const send = vi.fn<typeof fetch>(async () => Response.json({ ...full, runIds }))
  mount(send, full)
  expect(confirm().disabled).toBe(true)
  const list = await screen.findByRole("list", { name: "Affected runs" })
  expect(screen.getByText("Affected runs · 10,000")).toBeTruthy()
  expect(screen.getByText("Available slots · 0/10,000")).toBeTruthy()
  expect(list.children.length).toBe(100)
  expect(screen.queryByText("run-101")).toBeNull()
  list.scrollTop = 400
  fireEvent.click(button("Next page"))
  expect(document.activeElement).toBe(list)
  expect(list.scrollTop).toBe(0)
  expect(list.getAttribute("start")).toBe("101")
  expect(screen.getByText("run-101")).toBeTruthy()
  expect(screen.queryByText("run-1")).toBeNull()
  fireEvent.click(button("Last page"))
  expect(screen.getByText("9,901–10,000 of 10,000")).toBeTruthy()
  expect(screen.getByText("z".repeat(128))).toBeTruthy()
  expect(button("Next page").disabled).toBe(true)
  fireEvent.click(button("Previous page"))
  expect(screen.getByText("run-9801")).toBeTruthy()
  fireEvent.click(button("First page"))
  expect(button("Previous page").disabled).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]?.[0]).toBe(`${path}/impact`)
  expect(send.mock.calls[0]?.[1]?.method).toBe("GET")
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
  expect(confirm().disabled).toBe(false)
})

test("only one exact, tracked POST is sent and the dialog stays locked until success", async () => {
  const write = deferred()
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockReturnValueOnce(write.promise)
  const { close, reload, track, update } = mount(send)
  await screen.findByText("older-than-history")
  update({ disabled: true })
  fireEvent.click(confirm())
  expect(send).toHaveBeenCalledTimes(1)
  update({ disabled: false, current: { ...node } })
  fireEvent.click(confirm())
  fireEvent.click(confirm())
  expect(button("Close").disabled).toBe(true)
  expect(button("Refresh").disabled).toBe(true)
  expect(close).not.toHaveBeenCalled()
  expect(reload).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledTimes(2)
  const [url, options] = send.mock.calls[1] ?? []
  expect(url).toBe(`${path}/drain`)
  expect(options).toMatchObject({ method: "POST", body: "{}" })
  const headers = new Headers(options?.headers)
  expect(headers.get("If-Match")).toBe('"9007199254740993"')
  expect(headers.get("X-CSRF-Token")).toBe("test")
  const key = headers.get("Idempotency-Key")
  expect(key).toBeTruthy()
  expect(track).toHaveBeenCalledExactlyOnceWith(key, true)
  update({ current: drained })
  expect(screen.getByText(en.t("drainPending"))).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
  await act(async () => write.resolve(Response.json(drained)))
  expect(track).toHaveBeenLastCalledWith(key, false)
  expect(close).toHaveBeenCalledTimes(1)
  expect(reload).toHaveBeenCalledTimes(1)
})

test("a verified empty impact is distinct from missing data and respects offline state in Chinese", async () => {
  const idle = { ...node, active: 0 }
  const send = vi.fn<typeof fetch>(async () => Response.json({ ...idle, runIds: [] }))
  const { update } = mount(send, idle, zh)
  expect(await screen.findByText("受影响的任务 · 0")).toBeTruthy()
  expect(screen.getByText("可用槽位 · 4/4")).toBeTruthy()
  expect(screen.queryByRole("list")).toBeNull()
  expect(button("确认").disabled).toBe(false)
  update({}, true)
  expect(button("确认").disabled).toBe(true)
  expect(screen.getByText("离线")).toBeTruthy()
  expect(send).toHaveBeenCalledTimes(1)
})

test.each([
  ["incomplete", { runIds: ["only-one"] }],
  ["redacted", { runIds: [] }],
  ["missing", { runIds: undefined }],
  ["duplicate", { runIds: ["same", "same"] }],
  ["blank", { runIds: ["a", " "] }],
  ["invalid ID", { runIds: ["a", "bad/id"] }],
  ["wrong node", { nodeId: "another" }],
  ["not ready", { state: "offline" }],
  ["stale", { revision: "9007199254740992" }],
  ["different capacity", { capacity: 3 }],
  ["changed count", { active: 1, runIds: ["a"] }],
] as const)("a %s impact never enables a write", async (_, changes) => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ ...snapshot, ...changes }))
  mount(send)
  await screen.findByRole("alert")
  expect(confirm().disabled).toBe(true)
  expect(screen.queryByRole("list")).toBeNull()
  fireEvent.click(confirm())
  expect(send).toHaveBeenCalledTimes(1)
})

test.each([
  { nodeId: ".." },
  { nodeId: "other/worker" },
  { revision: "01" },
  { revision: "0" },
  { revision: "1e3" },
  { revision: "3.2" },
  { revision: "1".repeat(20) },
  { active: 0, capacity: 0 },
  { capacity: 1.5 },
  { capacity: 10001 },
  { capacity: 1 },
  { active: -1 },
  { active: 1.5 },
])("even matching projections must have valid values %o", async (invalid) => {
  const selected = { ...node, ...invalid }
  const send = vi.fn<typeof fetch>(async () => Response.json({ ...snapshot, ...selected }))
  mount(send, selected)
  await screen.findByRole("alert")
  expect(confirm().disabled).toBe(true)
})

test("a retry replaces rejected or invalid data without using the previous list", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(denied("forbidden"))
    .mockResolvedValueOnce(denied("shared_pool"))
    .mockResolvedValueOnce(Response.json({ ...snapshot, revision: 1 }))
    .mockResolvedValueOnce(Response.json(snapshot))
  mount(send)
  await screen.findByText("recent")
  refresh()
  for (const key of ["forbidden", "drainShared", "drainIncomplete"] as const) {
    await screen.findByText(en.t(key))
    expect(screen.queryByText("recent")).toBeNull()
    expect(confirm().disabled).toBe(true)
    fireEvent.click(button("Retry"))
  }
  await screen.findByText("recent")
  expect(confirm().disabled).toBe(false)
  expect(send.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true)
})

test("scope changes and refresh discard late responses, and closing aborts the outstanding read", async () => {
  const old = deferred()
  const pending = deferred()
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockReturnValueOnce(old.promise)
  const { update, unmount } = mount(send)
  await screen.findByText("recent")
  refresh()
  expect(confirm().disabled).toBe(true)
  expect(screen.queryByText("recent")).toBeNull()
  const next = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ...node, runIds: ["own", "other"] }))
    .mockReturnValueOnce(pending.promise)
  update({ api: teamClient({ fetch: next }, undefined, vi.fn(), "new") })
  expect(send.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
  await screen.findByText("own")
  await act(async () => old.resolve(Response.json(snapshot)))
  expect(screen.queryByText("recent")).toBeNull()
  refresh()
  expect(confirm().disabled).toBe(true)
  expect(screen.queryByText("own")).toBeNull()
  unmount()
  expect(next.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
})

test("loss or change of the projected node withdraws previously verified impact immediately", async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json(snapshot))
  const { update } = mount(send)
  await screen.findByText("recent")
  for (const current of [
    undefined,
    { ...node, nodeId: "other" },
    { ...node, state: "draining" },
    { ...node, active: 0 },
    { ...node, capacity: 8 },
    { ...node, revision: "9007199254740994" },
  ]) {
    update({ current })
    expect(confirm().disabled).toBe(true)
    expect(screen.queryByText("recent")).toBeNull()
    expect(screen.getByRole("alert").textContent).toBe(en.t("drainChanged"))
    update({ current: node })
    expect(confirm().disabled).toBe(true)
    await screen.findByText("recent")
  }
})

test("refresh can advance to a newer ready projection but cannot roll back the review", async () => {
  const selected = { ...node, revision: "9" }
  const newer = { ...node, revision: "10", active: 1 }
  const send = vi.fn<typeof fetch>(async () => Response.json({ ...newer, runIds: ["replacement"] }))
  const { update, reload } = mount(send, selected)
  await screen.findByRole("alert")
  expect(confirm().disabled).toBe(true)
  update({ current: newer })
  expect(confirm().disabled).toBe(true)
  refresh()
  await screen.findByText("replacement")
  expect(confirm().disabled).toBe(false)
  expect(reload).toHaveBeenCalledTimes(1)
  update({ current: selected })
  refresh()
  expect(confirm().disabled).toBe(true)
  expect(screen.queryByText("replacement")).toBeNull()
  expect(send).toHaveBeenCalledTimes(2)
})

test("after a conflict the old revision stays blocked and a new review needs a new click", async () => {
  const newer = { ...node, revision: "9007199254740994", active: 1 }
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(denied("revision_mismatch", 412))
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ ...newer, runIds: ["replacement"] }))
    .mockResolvedValueOnce(Response.json({ ...drained, revision: "9007199254740995", active: 1 }))
  const { close, update } = mount(send)
  await screen.findByText("recent")
  fireEvent.click(confirm())
  await screen.findByRole("alert")
  expect(confirm().disabled).toBe(true)
  expect(close).not.toHaveBeenCalled()
  refresh()
  await screen.findByRole("alert")
  expect(confirm().disabled).toBe(true)
  update({ current: newer })
  refresh()
  await screen.findByText("replacement")
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET", "GET"])
  expect(confirm().disabled).toBe(false)
  fireEvent.click(confirm())
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
  expect(new Headers(send.mock.calls[4]?.[1]?.headers).get("If-Match")).toBe('"9007199254740994"')
})

test.each(["lost", "wrong node", "wrong state"])(
  "a %s write result keeps the receipt pending",
  async (kind) => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(snapshot))
    if (kind === "lost") send.mockRejectedValueOnce(Error("offline"))
    else
      send.mockResolvedValueOnce(
        Response.json(kind === "wrong node" ? { ...drained, nodeId: "other" } : node),
      )
    const { close, reload, track } = mount(send)
    await screen.findByText("recent")
    fireEvent.click(confirm())
    await screen.findByText(en.t("unknown_outcome"))
    expect(confirm().disabled).toBe(true)
    expect(button("Refresh").disabled).toBe(true)
    expect(button("Close").disabled).toBe(false)
    expect(track).toHaveBeenCalledExactlyOnceWith(expect.any(String), true)
    expect(close).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(2)
  },
)
