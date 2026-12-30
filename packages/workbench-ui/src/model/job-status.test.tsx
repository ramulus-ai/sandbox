// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { loadLocale } from "@sandbox/i18n"
import { APIError, type Job, type Operation, TerminalDecoder } from "@sandbox/sdk"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { Jobs } from "../features/Jobs.tsx"
import { Context } from "./context.tsx"
import { LocaleContext } from "./locale.tsx"
import { authenticate, type Session } from "./session.ts"

const job: Job = {
  id: "private-job",
  operationId: "private-operation",
  volumeId: "private-volume",
  state: "running",
  createdAt: "2026-01-01T00:00:00Z",
  cleanup: false,
  exitCode: -1,
  stdout: "private output",
  stderr: "private error",
  truncated: false,
  image: "private-image",
  network: "none",
  cpus: 1,
  memoryMB: 256,
  timeoutSeconds: 60,
}
let session: Session | undefined
afterEach(() => {
  cleanup()
  session?.dispose()
  session = undefined
  sessionStorage.clear()
})

async function setup(lang: "en" | "zh-CN", initial = job, shell?: typeof window.fetch) {
  const locale = await loadLocale(lang)
  const detail = vi.fn(async () => Response.json(initial))
  const fetch: typeof window.fetch = async (url, options) => {
    const path = new URL(String(url)).pathname
    if (path === "/v1/info")
      return Response.json({
        version: "v1",
        credentialId: "admin",
        admin: true,
        image: "local",
        network: "none",
        isolation: "docker",
        features: ["jobs", "terminal"],
        runnerReady: true,
        backupOnline: false,
        backupConfigured: false,
        sourceUrl: "/source.tar.gz",
        limits: {
          cpus: 1,
          memoryMB: 512,
          timeoutSeconds: 60,
          outputBytes: 4096,
          volumeBytes: 65536,
          concurrent: 2,
          volumes: 4,
        },
      })
    if (path === "/v1/jobs") return Response.json({ items: [initial, { ...job, id: "second" }] })
    if (path === "/v1/jobs/private-job") return detail()
    if (shell && (path.endsWith("/terminal") || path.startsWith("/v1/operations/")))
      return shell(url, options)
    if (path.endsWith("/terminal"))
      return Response.json({ cursor: 4, data: btoa("tail"), truncated: false, closed: true })
    throw Error("Unexpected request")
  }
  const s = await authenticate({ origin: location.origin, fetch, locale }, "synthetic", false, vi.fn())
  session = s
  await Promise.all([s.client.job(job.id), s.client.read("jobs")])
  const page = (list = false) => (
    <StrictMode>
      <LocaleContext.Provider
        value={{ ...locale, theme: "system", chooseTheme: vi.fn(), chooseLanguage: vi.fn() }}
      >
        <Context.Provider value={{ ...s, logout: vi.fn() }}>
          {list ? <Jobs /> : <Jobs route={{ page: "jobs", job: job.id }} />}
        </Context.Provider>
      </LocaleContext.Provider>
    </StrictMode>
  )
  async function poll(changes: Partial<Job>) {
    detail.mockImplementation(async () => Response.json({ ...job, ...changes }))
    await act(async () => {
      await s.client.job(job.id, { force: true })
    })
    await paint()
  }
  return { ...s, page, poll, detail, t: locale.t }
}

async function paint() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
}

test("only report transitions update one polite region, even with an open terminal in Strict Mode", async () => {
  const { page, store, poll, t } = await setup("en")
  store.setState({
    history: new Map([[job.id, { command: ["private command", "private parameter"] }]]),
    lines: new Map([[job.id, { decoder: new TerminalDecoder(), text: "private " }]]),
  })
  const view = render(page())
  const live = screen.getByRole("status")
  expect(live.getAttribute("aria-live")).toBe("polite")
  expect(live.getAttribute("aria-atomic")).toBe("true")
  expect(live.textContent).toBe("")
  const writes: MutationRecord[] = []
  const observer = new MutationObserver((records) => writes.push(...records))
  observer.observe(live, { childList: true, characterData: true, subtree: true })
  await paint()
  expect(live.textContent).toBe("Report — Running")
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  await screen.findByText("private tail")
  const control = screen.getByRole("button", { name: t("fullscreen") })
  control.focus()
  await poll({ stdout: "secret", stderr: "new tail", truncated: true })
  view.rerender(page())
  await paint()
  expect(live.textContent).toBe("Report — Running")
  await poll({ state: "recovery" })
  expect(live.textContent).toBe("Report — Recovering — Cleanup pending")
  await poll({ state: "interrupted", error: "private diagnostic" })
  expect(live.textContent).toBe("Report — Interrupted — Cleanup pending")
  await poll({ state: "interrupted", cleanup: true })
  expect(live.textContent).toBe("Report — Interrupted — Cleanup verified")
  await poll({ state: "interrupted", cleanup: true })
  expect(screen.getByRole("status")).toBe(live)
  expect([...view.container.querySelectorAll("[aria-live]")]).toEqual([live])
  expect(document.activeElement).toBe(control)
  expect(writes.concat(observer.takeRecords())).toHaveLength(4)
  observer.disconnect()
})

test("a completed report opens in Chinese and list chips never become live regions", async () => {
  const { page, poll, t } = await setup("zh-CN", { ...job, state: "succeeded", cleanup: true })
  const view = render(page(true))
  expect(screen.getAllByRole("link")).toHaveLength(2)
  expect(screen.queryByRole("status")).toBeNull()
  expect(view.container.querySelector("[aria-live]")).toBeNull()
  view.rerender(page())
  await paint()
  const live = screen.getByRole("status")
  expect(live.textContent).toBe("报告 — 成功 — 清理已确认")
  await poll({ state: "private state", cleanup: true })
  expect(live.textContent).toBe(`报告 — ${t("unknown")} — 清理已确认`)
  view.rerender(page(true))
  expect(screen.queryByRole("status")).toBeNull()
})

test("an invalidated snapshot and its late poll never announce over a confirmed result", async () => {
  const { client, page, detail, poll } = await setup("en")
  let finish!: (response: Response) => void
  const late = new Promise<Response>((resolve) => {
    finish = resolve
  })
  detail.mockReturnValue(late)
  client.invalidate(["job", job.id])
  render(page())
  const live = screen.getByRole("status")
  await paint()
  expect(client.inspect(["job", job.id]).refreshing).toBe(true)
  expect(live.textContent).toBe("")
  act(() => client.invalidate(["job", job.id]))
  await poll({ state: "failed", cleanup: true })
  expect(live.textContent).toBe("Report — Failed — Cleanup verified")
  finish(Response.json(job))
  await paint()
  expect(live.textContent).toBe("Report — Failed — Cleanup verified")
})

test("a finished shell response keeps the last output and hides stale controls before the report catches up", async () => {
  const { client, page, t, store } = await setup("en")
  store.setState({
    lines: new Map([[job.id, { decoder: new TerminalDecoder(), text: "previous output" }]]),
  })
  const read = vi.spyOn(client, "terminal").mockRejectedValue(new APIError(409, "finished"))
  const refresh = vi.spyOn(client, "invalidate")
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  await screen.findByText(t("closed"))
  expect(screen.getByText("previous output")).toBeTruthy()
  expect(screen.queryByText(t("reconnect"))).toBeNull()
  expect(screen.queryByText(t("attach"))).toBeNull()
  expect(read).toHaveBeenCalled()
  expect(refresh).toHaveBeenCalledWith(["job", job.id])
})
test("a real disconnect allows an explicit retry, but a closed job cannot reconnect or replay", async () => {
  const { client, page, t, poll } = await setup("en")
  const write = vi.spyOn(client, "writeTerminal").mockResolvedValue({ accepted: true })
  const read = vi.spyOn(client, "terminal").mockRejectedValue(new APIError(0, "transport_error"))
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  const field = await screen.findByRole("textbox", { name: t("input") })
  fireEvent.change(field, { target: { value: "first input" } })
  fireEvent.keyDown(field, { key: "Enter" })
  const retry = await screen.findByRole("button", { name: t("reconnect") })
  expect(screen.queryByText(t("queued"))).toBeNull()
  const before = read.mock.calls.length
  fireEvent.click(retry)
  await screen.findByRole("button", { name: t("reconnect") })
  expect(read).toHaveBeenCalledTimes(before + 1)
  fireEvent.change(field, { target: { value: "unsent" } })
  await poll({ state: "canceled", cleanup: true })
  expect(screen.getByText(t("closed"))).toBeTruthy()
  expect(screen.queryByText(t("reconnect"))).toBeNull()
  expect(screen.queryByText(t("queued"))).toBeNull()
  expect(screen.queryByText(t("write"))).toBeNull()
  const draft = screen.getByRole("textbox", { name: t("input") }) as HTMLTextAreaElement
  expect(draft.readOnly).toBe(true)
  expect(draft.value).toBe("unsent")
  expect(write).toHaveBeenCalledOnce()
})
test("a refused final input preserves the text for copying without claiming it was queued", async () => {
  const { client, page, t } = await setup("en")
  const write = vi.spyOn(client, "writeTerminal").mockRejectedValue(new APIError(409, "shell_closed"))
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  const field = await screen.findByRole("textbox", { name: t("input") })
  fireEvent.change(field, { target: { value: "not delivered" } })
  fireEvent.keyDown(field, { key: "Enter" })
  await screen.findByText(t("closed"))
  expect(screen.getByDisplayValue("not delivered").hasAttribute("readonly")).toBe(true)
  expect(screen.queryByText(t("queued"))).toBeNull()
  expect(screen.queryByText(t("write"))).toBeNull()
  expect(write).toHaveBeenCalledOnce()
})

const receipt: Operation = {
  id: "input-receipt",
  action: "job.input",
  resourceId: job.id,
  createdAt: job.createdAt,
  state: "succeeded",
}

function frame(text: string, cursor = text.length, truncated = false) {
  return Response.json({ cursor, data: btoa(text), truncated, closed: false })
}

test("a lost line response is checked by key across navigation and never resubmitted", async () => {
  let lose!: () => void
  const gate = new Promise<Response>((_, reject) => {
    lose = () => reject(new TypeError("lost"))
  })
  const writes: string[] = []
  const checks: string[] = []
  const { page, t, store } = await setup("zh-CN", job, async (url, options) => {
    const path = new URL(String(url)).pathname
    if (options?.method === "POST") {
      writes.push(new Headers(options.headers).get("Idempotency-Key") ?? "")
      return gate
    }
    if (path.endsWith("/terminal")) return frame("once")
    checks.push(path)
    return Response.json(receipt)
  })
  const view = render(page())
  const open = async () => {
    fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
    return (await screen.findByRole("textbox", { name: t("input") })) as HTMLTextAreaElement
  }
  const first = await open()
  fireEvent.change(first, { target: { value: "私人输入" } })
  fireEvent.keyDown(first, { key: "Enter", repeat: true })
  expect(writes).toEqual([])
  fireEvent.keyDown(first, { key: "Enter" })
  await waitFor(() => expect(writes).toHaveLength(1))
  expect(JSON.stringify(sessionStorage)).not.toContain("私人输入")
  view.rerender(page(true))
  view.rerender(page())
  const next = await open()
  expect(next.readOnly).toBe(true)
  expect(next.value).toBe("私人输入")
  expect(checks).toEqual([])
  fireEvent.keyDown(next, { key: "Enter" })
  await act(async () => lose())
  await screen.findByText("once")
  expect(next.value).toBe("")
  expect(next.readOnly).toBe(false)
  expect(checks).toEqual(["/v1/operations/by-key/" + writes[0]])
  expect(store.getState().receipts).toEqual([])
  expect(writes).toHaveLength(1)
  expect(screen.getByText(t("queued"))).toBeTruthy()
})

test("a recovered rejection leaves the unsent line editable with no automatic retry", async () => {
  let writes = 0
  const { page, t, store } = await setup("en", job, async (_url, options) => {
    if (options?.method === "POST") {
      writes++
      throw new Error("lost")
    }
    return Response.json({ ...receipt, state: "failed", error: "shell_busy" })
  })
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  const field = (await screen.findByRole("textbox", { name: t("input") })) as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: "keep this" } })
  fireEvent.keyDown(field, { key: "Enter" })
  await screen.findByText(t("inputRejected"))
  expect(field.readOnly).toBe(false)
  expect(field.value).toBe("keep this")
  expect(writes).toBe(1)
  expect(store.getState().receipts).toEqual([])
})

test("ambiguous, interrupted and unrelated receipts require review or explicit discard", async () => {
  const results = [
    { ...receipt, resourceId: "different" },
    { ...receipt, action: "job.start" },
    { ...receipt, state: "interrupted" },
  ]
  let writes = 0
  const { page, t, store } = await setup("en", job, async (_url, options) => {
    if (options?.method === "POST") {
      writes++
      throw new Error("lost")
    }
    return Response.json(results.shift())
  })
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  const field = (await screen.findByRole("textbox", { name: t("input") })) as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: "unconfirmed" } })
  fireEvent.keyDown(field, { key: "Enter" })
  for (let i = 0; i < 3; i++) {
    const review = await screen.findByRole("button", { name: t("review") })
    expect(field.value).toBe("unconfirmed")
    expect(field.readOnly).toBe(true)
    fireEvent.keyDown(field, { key: "Enter" })
    if (i < 2) fireEvent.click(review)
  }
  expect(results).toHaveLength(0)
  fireEvent.click(screen.getByRole("button", { name: t("inputContinue") }))
  const dialog = within(screen.getByRole("dialog"))
  expect(dialog.getByText(t("inputDismiss"))).toBeTruthy()
  fireEvent.click(dialog.getByRole("button", { name: t("inputContinue") }))
  expect(field.value).toBe("")
  expect(field.readOnly).toBe(false)
  expect(writes).toBe(1)
  expect(store.getState().receipts).toHaveLength(1)
  expect(screen.queryByText(t("queued"))).toBeNull()
})

test("the next mounted line view can resolve a receipt saved before reload without a draft", async () => {
  const key = "previous-input"
  sessionStorage.setItem(
    "sandbox.pending.admin",
    JSON.stringify([
      {
        origin: location.origin,
        credentialId: "admin",
        kind: "terminal",
        action: "job.input",
        resourceId: job.id,
        id: receipt.id,
        key,
      },
    ]),
  )
  const traffic: string[] = []
  const { page, t, store } = await setup("en", job, async (url, options) => {
    const path = new URL(String(url)).pathname
    traffic.push((options?.method ?? "GET") + " " + path)
    if (path.endsWith("/terminal")) return frame("visible", 33, true)
    return Response.json(receipt)
  })
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  const log = await screen.findByText(/visible/)
  expect(log.textContent).toContain(t("gap"))
  expect(store.getState().lines.get(job.id)?.decoder.cursor).toBe(33)
  expect(store.getState().receipts).toEqual([])
  expect(traffic).toContain("GET /v1/operations/" + receipt.id)
  expect(traffic.every((s) => s.startsWith("GET "))).toBe(true)
  expect(screen.queryByRole("alert")).toBeNull()
})

test("UTF-8 limit includes the newline and multiline confirmation follows validation", async () => {
  const { page, t, client } = await setup("en")
  const write = vi.spyOn(client, "writeTerminal").mockResolvedValue({ accepted: true })
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  const field = await screen.findByRole("textbox", { name: t("input") })
  const text = "花".repeat(1364) + "\nab"
  fireEvent.change(field, { target: { value: text + "x" } })
  fireEvent.keyDown(field, { key: "Enter" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(screen.getByRole("alert").textContent).toContain(t("inputOver", { count: 1 }))
  fireEvent.change(field, { target: { value: text } })
  fireEvent.keyDown(field, { key: "Enter" })
  const dialog = within(screen.getByRole("dialog"))
  expect(write).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole("button", { name: t("write") }))
  await waitFor(() => expect(write).toHaveBeenCalledExactlyOnceWith(job.id, text + "\n"))
})

test("only a requested excerpt is read aloud, later output stays quiet", async () => {
  const { page, t, store } = await setup("en")
  store.setState({
    lines: new Map([[job.id, { decoder: new TerminalDecoder(), text: "older\na\nb\nc\n" }]]),
  })
  render(page())
  fireEvent.click(screen.getByRole("button", { name: t("terminal") }))
  await screen.findByText(/older/)
  await screen.findByText(t("closed"))
  expect(screen.getAllByRole("status")).toHaveLength(1)
  fireEvent.click(screen.getByRole("button", { name: t("readTail") }))
  await paint()
  const announcement = screen.getAllByRole("status").at(-1)
  expect(announcement?.textContent).toBe("a\nb\nc\ntail")
  await act(async () => {
    const current = store.getState().lines.get(job.id)
    if (current) store.setState({ lines: new Map([[job.id, { ...current, text: "new output" }]]) })
  })
  expect(screen.getByText("new output")).toBeTruthy()
  expect(announcement?.textContent).toBe("a\nb\nc\ntail")
})
