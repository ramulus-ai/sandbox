// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { loadLocale } from "@sandbox/i18n"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { mountWorkbench } from "../index.tsx"
import Shell from "../shell/Shell.tsx"
import { Modal, Segments } from "../ui/Controls.tsx"
import { LocaleContext } from "./locale.tsx"
import { authenticate, type Session } from "./session.ts"

const locale = await loadLocale("en")
const { t } = locale
const preferences = {
  ...locale,
  theme: "system" as const,
  chooseLanguage: vi.fn(),
  chooseTheme: vi.fn(),
}
const volume = { id: "v", name: "Garden", state: "ready", createdAt: "2026-01-01T00:00:00Z" }
let session: Session | undefined
function workbenchFetch(hash: string, volumes: (typeof volume)[]) {
  const limits = { cpus: 1, memoryMB: 256, timeoutSeconds: 60 }
  const info = {
    version: "v1",
    admin: true,
    credentialId: "admin",
    image: "local",
    isolation: "docker",
    network: "none",
    sourceUrl: "/source.tar.gz",
    backupConfigured: false,
    backupOnline: false,
    runnerReady: true,
    features: ["jobs", "volumes", "terminal"],
    limits: { ...limits, outputBytes: 65536, volumeBytes: 1024, concurrent: 1, volumes: 2 },
  }
  const job = {
    ...limits,
    id: "j",
    volumeId: volume.id,
    operationId: "op",
    createdAt: volume.createdAt,
    state: "running",
    image: "local",
    network: "none",
    stdout: "",
    stderr: "",
    truncated: false,
    exitCode: -1,
    cleanup: false,
  }
  const fetch: typeof window.fetch = async (url) => {
    if (String(url).endsWith("/info")) return Response.json(info)
    if (String(url).endsWith("/volumes/v")) return Response.json(volume)
    if (String(url).endsWith("/volumes/v/files"))
      return Response.json({
        items: [
          { path: "aster.txt", size: 1 },
          { path: "fox.txt", size: 1 },
        ],
      })
    if (String(url).includes("/volumes/v/file?")) return new Response("x")
    if (String(url).endsWith("/volumes")) return Response.json({ items: volumes })
    return Response.json({ items: hash.endsWith("/terminal") ? [job] : [] })
  }
  return fetch
}
async function mount(hash = "#/workspaces", volumes = [volume], fetch = workbenchFetch(hash, volumes)) {
  history.replaceState(null, "", hash)
  session = await authenticate({ origin: location.origin, locale, fetch }, "synthetic", false, vi.fn())
  render(
    <StrictMode>
      <LocaleContext.Provider value={preferences}>
        <Shell session={session} logout={vi.fn()} />
      </LocaleContext.Provider>
    </StrictMode>,
  )
  return session
}
afterEach(() => {
  cleanup()
  session?.dispose()
  session = undefined
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function navigate(hash: string) {
  history.replaceState(null, "", hash)
  fireEvent(window, new Event("hashchange"))
}

test("a warm link to a newly created workspace refreshes the index and its jobs once", async () => {
  const rows = [{ ...volume, id: "old", name: "Orchid" }]
  const request = vi.fn(workbenchFetch("#/w/v/terminal", rows))
  const { client } = await mount("#/workspaces", rows, request)
  await waitFor(() => expect(client.peek("volumes")?.length).toBe(1))
  await waitFor(() => expect(client.peek("jobs")).toBeDefined())
  request.mockClear()
  rows.push(volume)
  navigate("#/w/v/terminal")
  expect(screen.queryByText(t("not_found"))).toBeNull()
  await screen.findByLabelText(t("input"))
  const reads = () => request.mock.calls.map(([url]) => new URL(String(url)).pathname).sort()
  expect(reads()).toEqual(["/v1/jobs", "/v1/volumes"])
  navigate("#/w/v/runs")
  navigate("#/w/v/terminal")
  await screen.findByLabelText(t("input"))
  expect(reads()).toEqual(["/v1/jobs", "/v1/volumes"])
})

test("a failed link refresh offers a retry that also reads the newly visible job", async () => {
  const rows: (typeof volume)[] = []
  const fetch = workbenchFetch("#/w/v/terminal", rows)
  let fail = false
  const request = vi.fn<typeof window.fetch>(async (url, init) => {
    if (fail && String(url).endsWith("/volumes")) return Response.json({}, { status: 503 })
    if (!rows.length && String(url).endsWith("/jobs")) return Response.json({ items: [] })
    return fetch(url, init)
  })
  const { client } = await mount("#/workspaces", rows, request)
  await waitFor(() => expect(client.peek("volumes")).toEqual([]))
  await waitFor(() => expect(client.peek("jobs")).toEqual([]))
  rows.push(volume)
  fail = true
  navigate("#/w/v/terminal")
  const retry = await screen.findByRole("button", { name: t("retry") })
  expect(screen.queryByText(t("not_found"))).toBeNull()
  fail = false
  request.mockClear()
  fireEvent.click(retry)
  await screen.findByLabelText(t("input"))
  expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/v1/volumes",
    "/v1/jobs",
  ])
})

test("an absent workspace is confirmed once and a device never broadens its scope", async () => {
  for (const scoped of [false, true]) {
    const fetch = workbenchFetch("#/workspaces", [volume])
    const request = vi.fn<typeof window.fetch>(async (url, init) => {
      const res = await fetch(url, init)
      if (scoped && String(url).endsWith("/info"))
        return Response.json({ ...(await res.json()), admin: false, volumeId: "v" })
      return res
    })
    const { client } = await mount("#/w/v/runs", [volume], request)
    await waitFor(() =>
      expect(scoped ? client.peek(["volume", "v"]) : client.peek("volumes")).toBeDefined(),
    )
    await waitFor(() => expect(client.peek("jobs")).toBeDefined())
    request.mockClear()
    navigate("#/w/unknown/files")
    await screen.findByText(t("not_found"))
    expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(
      scoped ? [] : ["/v1/volumes"],
    )
    cleanup()
    session?.dispose()
    session = undefined
  }
})

test("composition and extra modifiers never invoke global search", async () => {
  await mount()
  const from = screen.getByRole("button", { name: t("new") })
  from.focus()
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { altKey: true }]) {
    expect(fireEvent.keyDown(from, { key: "k", ctrlKey: true, ...extra })).toBe(true)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(from)
  }
})

test("search keeps composition intact, then Escape clears, closes and restores focus", async () => {
  await mount()
  const from = screen.getByRole("button", { name: t("new") })
  from.focus()
  expect(fireEvent.keyDown(from, { key: "k", metaKey: true })).toBe(false)
  const field = screen.getByRole("searchbox", { name: t("search") }) as HTMLInputElement
  expect(document.activeElement).toBe(field)
  fireEvent.change(field, { target: { value: "花" } })
  fireEvent.keyDown(field, { key: "Escape", isComposing: true })
  fireEvent.keyDown(field, { key: "Escape", keyCode: 229 })
  expect(field.value).toBe("花")
  fireEvent.keyDown(field, { key: "Escape" })
  expect(field.value).toBe("")
  expect(document.activeElement).toBe(field)
  fireEvent.keyDown(field, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(from)
})

test("closing search after the sidebar folds returns to workspace navigation", async () => {
  vi.stubGlobal("innerWidth", 1180)
  await mount()
  const sidebar = screen.getByRole("complementary")
  const from = within(sidebar).getByRole("searchbox")
  from.focus()
  fireEvent.keyDown(from, { key: "k", ctrlKey: true })
  const field = screen.getByRole("searchbox", { name: t("search") })
  vi.stubGlobal("innerWidth", 820)
  fireEvent(window, new Event("resize"))
  expect(from.isConnected).toBe(false)
  fireEvent.keyDown(field, { key: "Escape" })
  expect(document.activeElement).toBe(screen.getByRole("link", { name: t("workspaces") }))
})

test("closing search returns to the next row when a refresh removes the shortcut source", async () => {
  const rows = [volume, { ...volume, id: "b", name: "Orchid" }]
  const { client } = await mount("#/workspaces", rows)
  const sidebar = within(screen.getByRole("complementary"))
  const from = await sidebar.findByRole("link", { name: /Garden/ })
  from.focus()
  fireEvent.keyDown(from, { key: "k", ctrlKey: true })
  const field = screen.getByRole("searchbox", { name: t("search") })
  rows.shift()
  await act(async () => {
    await client.volumes({ force: true })
  })
  expect(from.isConnected).toBe(false)
  expect(document.activeElement).toBe(field)
  fireEvent.keyDown(field, { key: "Escape" })
  expect(document.activeElement).toBe(sidebar.getByRole("link", { name: /Orchid/ }))
})

test.each(["#/jobs", "#/w/v/terminal"])(
  "the mounted draft preserves committed IME text without inserting a newline on %s",
  async (hash) => {
    const command = hash === "#/jobs"
    history.replaceState(null, "", hash)
    sessionStorage.setItem("sandbox.access", "synthetic")
    const parent = document.body.appendChild(document.createElement("div"))
    let dispose: (() => void) | undefined
    try {
      const fetch = vi.fn(workbenchFetch(hash, [volume]))
      await act(async () => {
        dispose = mountWorkbench(parent, { origin: location.origin, locale, fetch })
      })
      if (command) {
        fireEvent.click(await screen.findByRole("button", { name: t("run") }, { timeout: 3500 }))
      }
      const field = (await screen.findByRole(
        "textbox",
        { name: t(command ? "literal" : "input") },
        { timeout: 3500 },
      )) as HTMLTextAreaElement
      field.focus()
      const submitted = vi.fn()
      field.form?.addEventListener("submit", submitted)
      if (command) expect(field.getAttribute("aria-keyshortcuts")).toBe("Control+Enter Meta+Enter")
      fireEvent.compositionStart(field)
      expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 229, isComposing: true })).toBe(true)
      fireEvent.change(field, { target: { value: "春天" } })
      fireEvent.compositionEnd(field, { data: "春天" })
      for (const extra of [{}, { ctrlKey: true }, { metaKey: true }]) {
        expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 229, ...extra })).toBe(false)
      }
      expect(fireEvent.keyDown(field, { key: "Escape", keyCode: 229 })).toBe(!command)
      expect(field.value).toBe("春天")
      expect(document.activeElement).toBe(field)
      expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 13, shiftKey: true })).toBe(true)
      if (command) {
        expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 13 })).toBe(true)
        expect(fireEvent.keyDown(field, { key: "Escape", keyCode: 27 })).toBe(true)
      }
      const writes = () => fetch.mock.calls.filter(([, init]) => init?.method === "POST")
      expect(writes()).toHaveLength(0)
      expect(
        fireEvent.keyDown(field, { key: "Enter", keyCode: 13, ctrlKey: command, repeat: true }),
      ).toBe(false)
      expect(submitted).not.toHaveBeenCalled()
      expect(writes()).toHaveLength(0)
      expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 13, ctrlKey: command })).toBe(false)
      expect(submitted).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(writes()).toHaveLength(1))
      const [url, init] = writes()[0] ?? []
      expect(String(url).endsWith(command ? "/jobs" : "/jobs/j/terminal")).toBe(true)
      expect(JSON.parse(String(init?.body))).toMatchObject(
        command ? { command: ["春天"] } : { input: "春天\n" },
      )
    } finally {
      if (dispose) act(dispose)
      parent.remove()
    }
  },
)

test("the line terminal keeps control keys and sends only after composition", async () => {
  const { client } = await mount("#/w/v/terminal")
  const write = vi.spyOn(client, "writeTerminal").mockRejectedValue(new Error("stop after send"))
  const input = await screen.findByRole("textbox", { name: t("input") })
  input.focus()
  const expand = screen.getByRole("button", { name: t("fullscreen") })
  expect(fireEvent.mouseDown(expand, { button: 0 })).toBe(false)
  expect(fireEvent.mouseDown(expand, { button: 2 })).toBe(true)
  expect(document.activeElement).toBe(input)
  fireEvent.change(input, { target: { value: "花" } })
  expect(fireEvent.keyDown(input, { key: "k", ctrlKey: true })).toBe(true)
  expect(document.activeElement).toBe(input)
  expect(screen.queryByRole("dialog")).toBeNull()
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true)
  for (const extra of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    expect(fireEvent.keyDown(input, { key: "Enter", ...extra })).toBe(true)
  }
  expect(write).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter" })
  expect(write).toHaveBeenCalledExactlyOnceWith("j", "花\n")
  await screen.findByRole("alert")
})

test("a composing shortcut cannot launch a run or replace the editor with search", async () => {
  const { client } = await mount("#/jobs")
  const run = vi.spyOn(client, "run").mockRejectedValue(new Error("stop after submit"))
  const from = screen.getByRole("button", { name: t("run") })
  from.focus()
  fireEvent.click(from)
  const input = screen.getByRole("textbox", { name: t("literal") })
  fireEvent.change(input, { target: { value: "pwd" } })
  fireEvent.keyDown(input, { key: "k", ctrlKey: true })
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, keyCode: 229 })
  for (const extra of [{ shiftKey: true }, { altKey: true }, { metaKey: true }]) {
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, ...extra })
  }
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true, ...modifier })).toBe(false)
  }
  expect(run).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
  expect(run).toHaveBeenCalledOnce()
  await screen.findByRole("alert")
})

test("cancel on a nested confirmation does not dismiss its parent sheet", () => {
  const outer = vi.fn()
  const inner = vi.fn()
  render(
    <LocaleContext.Provider value={preferences}>
      <Modal title="Details" close={outer}>
        <Modal title="Confirm" close={inner}>
          <input />
        </Modal>
      </Modal>
    </LocaleContext.Provider>,
  )
  const dialog = screen.getByRole("dialog", { name: "Confirm" })
  fireEvent(dialog, new Event("cancel", { cancelable: true }))
  expect(inner).toHaveBeenCalledOnce()
  expect(outer).not.toHaveBeenCalled()
})

test("segments leave IME and browser navigation keys alone", () => {
  const change = vi.fn()
  render(
    <Segments
      label="Mode"
      items={[
        ["a", "A"],
        ["b", "B"],
      ]}
      value="a"
      onChange={change}
    />,
  )
  const start = screen.getByText("A")
  start.focus()
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { metaKey: true }]) {
    expect(fireEvent.keyDown(start, { key: "ArrowLeft", ...extra })).toBe(true)
    expect(document.activeElement).toBe(start)
  }
  expect(change).not.toHaveBeenCalled()
  fireEvent.keyDown(start, { key: "ArrowRight" })
  expect(document.activeElement).toBe(screen.getByText("B"))
  expect(change).toHaveBeenCalledExactlyOnceWith("b")
})

async function previewFile() {
  await mount("#/w/v/files")
  const row = await screen.findByTitle("fox.txt")
  const scroll = row.closest(".scroll")
  if (!scroll) throw new Error("Missing file list")
  Object.defineProperties(scroll, { clientHeight: { value: 180 }, clientWidth: { value: 320 } })
  row.focus()
  fireEvent.click(row)
  const button = await screen.findByRole("button", { name: t("download") })
  const panel = button.closest("section")
  if (!panel) throw new Error("Missing preview")
  const back = within(panel).getByRole("button", { name: t("back") })
  back.focus()
  return { row, back }
}

test("Back returns keyboard focus to the same file after a preview closes", async () => {
  const { row, back } = await previewFile()
  fireEvent.click(back)
  await vi.waitFor(() => expect(document.activeElement === row).toBe(true))
  expect(row.getAttribute("aria-pressed")).toBe("false")
})

test("returning from a file preview leaves a new search focus in place", async () => {
  const { back } = await previewFile()
  fireEvent.click(back)
  const search = screen.getByRole("searchbox", { name: t("search") })
  search.focus()
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  expect(document.activeElement === search).toBe(true)
})
