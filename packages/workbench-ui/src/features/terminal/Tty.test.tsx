// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { loadLocale } from "@sandbox/i18n"
import { APIError, type Job, type PtySession, type SandboxClient } from "@sandbox/sdk"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { FitAddon } from "@xterm/addon-fit"
import { SearchAddon } from "@xterm/addon-search"
import { Unicode11Addon } from "@xterm/addon-unicode11"
import { Terminal } from "@xterm/xterm"
import { StrictMode } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { LocaleContext } from "../../model/locale.tsx"
import { Disconnected } from "../../ui/Controls.tsx"
import Tty from "./Tty.tsx"

const en = await loadLocale("en")
const { t } = en
const job: Job = {
  id: "job",
  operationId: "op",
  volumeId: "volume",
  state: "running",
  createdAt: "2026-01-01T00:00:00Z",
  cleanup: false,
  exitCode: -1,
  stdout: "",
  stderr: "",
  truncated: false,
  image: "local",
  network: "none",
  cpus: 1,
  memoryMB: 256,
  timeoutSeconds: 60,
}
const client = {
  job: vi.fn<SandboxClient["job"]>(),
  openPty: vi.fn<SandboxClient["openPty"]>(),
  invalidate: vi.fn(),
}
const identity = { credentialId: "device" }
vi.mock("../../model/context.tsx", () => ({
  useSession: () => ({ client, identity }),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function session() {
  const end = deferred<Awaited<PtySession["closed"]>>()
  return {
    end,
    closed: end.promise,
    cursor: 0,
    input: vi.fn<PtySession["input"]>().mockResolvedValue(undefined),
    resize: vi.fn<PtySession["resize"]>().mockResolvedValue(undefined),
    close: vi.fn(() => end.resolve({ reason: "detached", cursor: 0 })),
  }
}

function page({ task = job, offline = false, locale = en } = {}) {
  return (
    <StrictMode>
      <LocaleContext.Provider
        value={{ ...locale, theme: "system", chooseTheme: vi.fn(), chooseLanguage: vi.fn() }}
      >
        <Disconnected.Provider value={offline}>
          <Tty job={task} />
        </Disconnected.Provider>
      </LocaleContext.Provider>
    </StrictMode>
  )
}
function mount() {
  client.job.mockResolvedValue(job)
  let em!: Terminal
  const open = Terminal.prototype.open
  vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, node) {
    em = this
    open.call(this, node)
  })
  const view = render(page())
  return { ...view, em }
}
function button(name: string) {
  return screen.getByRole<HTMLButtonElement>("button", { name })
}
function options() {
  const call = client.openPty.mock.calls.at(-1)
  if (!call) throw new Error("Expected an attachment")
  return call[1]
}
async function attach(name = t("attach")) {
  const pty = session()
  client.openPty.mockResolvedValueOnce(pty)
  await act(async () => fireEvent.click(button(name)))
  expect(button(t("detach")).disabled).toBe(false)
  return pty
}
afterEach(() => {
  cleanup()
  identity.credentialId = "device"
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

test("a paste is reviewed once for its original attachment and never sent after a resync", async () => {
  const { em } = mount()
  const first = await attach()
  act(() => em.paste("first\nsecond"))
  expect(screen.getByRole("dialog").textContent).toContain("first\nsecond")
  expect(first.input).not.toHaveBeenCalled()
  await act(async () => first.end.resolve({ reason: "resync", cursor: 0 }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(em.textarea?.readOnly).toBe(true)
  expect(button("Ctrl+C").disabled).toBe(true)
  expect(document.activeElement).toBe(button(t("reconnect")))
  const second = await attach(t("reconnect"))
  expect(second.input).not.toHaveBeenCalled()
  act(() => em.paste("third\nfourth"))
  fireEvent.click(button(t("write")))
  expect(second.input).toHaveBeenCalledExactlyOnceWith("third\rfourth")
})

test("late input and resize failures cannot close a replacement connection or replay a control", async () => {
  const { em } = mount()
  const first = await attach()
  const old = options()
  const input = deferred<void>()
  const resize = deferred<void>()
  first.input.mockReturnValueOnce(input.promise)
  first.resize.mockReturnValueOnce(resize.promise)
  expect(first.resize).not.toHaveBeenCalled()
  act(() => {
    em.input("a")
    em.resize(102, 31)
  })
  expect(first.resize).toHaveBeenCalledExactlyOnceWith(102, 31)
  await act(async () => first.end.reject(new Error("stream ended")))
  expect(old.signal?.aborted).toBe(true)
  expect(screen.getByText(t("inputLost"))).toBeTruthy()
  act(() => em.paste("ignored\npaste"))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(client.openPty).toHaveBeenCalledOnce()
  const next = await attach(t("reconnect"))
  expect(client.job).toHaveBeenCalledExactlyOnceWith(job.id, { force: true, signal: options().signal })
  await act(async () => {
    input.reject(new Error("late input"))
    resize.reject(new Error("late resize"))
    await old.onData(Uint8Array.of(1), { cursor: 99, truncated: true })
  })
  expect(screen.queryByRole("alert")).toBeNull()
  expect(next.input).not.toHaveBeenCalled()
  expect(next.close).not.toHaveBeenCalled()
  expect(em.textarea?.readOnly).toBe(false)
  fireEvent.click(button("Ctrl+C"))
  expect(next.input).toHaveBeenCalledExactlyOnceWith("\x03")
})

test("an unconfirmed write closes immediately even if the stream has not finished", async () => {
  const { em } = mount()
  const pty = await attach()
  pty.close.mockImplementation(() => {})
  pty.input.mockRejectedValueOnce(new Error("unknown"))
  await act(async () => em.input("x"))
  expect(pty.close).toHaveBeenCalledOnce()
  expect(screen.getByText(t("inputLost"))).toBeTruthy()
  expect(em.textarea?.readOnly).toBe(true)
  expect(document.activeElement).toBe(button(t("reconnect")))
  client.job.mockResolvedValueOnce({ ...job, state: "succeeded" })
  await act(async () => fireEvent.click(button(t("reconnect"))))
  expect(button(t("closed")).disabled).toBe(true)
  expect(client.openPty).toHaveBeenCalledOnce()
  expect(pty.input).toHaveBeenCalledExactlyOnceWith("x")
})

test("reconnect waits for the last xterm write and resumes from applied bytes across a split character", async () => {
  const { em } = mount()
  await attach()
  const bytes = new TextEncoder().encode("花")
  const write = em.write.bind(em)
  let flush!: () => void
  vi.spyOn(em, "write").mockImplementationOnce((chunk, done) => {
    flush = () => write(chunk, done)
  })
  const applied = options().onData(bytes.slice(0, 1), { cursor: 1, truncated: false })
  fireEvent.click(button(t("detach")))
  const next = session()
  client.openPty.mockResolvedValueOnce(next)
  await act(async () => fireEvent.click(button(t("reconnect"))))
  expect(client.openPty).toHaveBeenCalledOnce()
  expect(em.textarea?.readOnly).toBe(true)
  await act(async () => {
    flush()
    await applied
  })
  expect(options().cursor).toBe(1)
  await act(async () => options().onData(bytes.slice(1), { cursor: 3, truncated: false }))
  const line = em.buffer.active.getLine(0)
  expect(line?.translateToString(true)).toBe("花")
  expect(line?.getCell(0)?.getWidth()).toBe(2)
  act(() => em.paste("one\ntwo"))
  expect(screen.getByRole("dialog")).toBeTruthy()
  await act(async () => options().onData(Uint8Array.of(65), { cursor: 500, truncated: true }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(next.input).not.toHaveBeenCalled()
  expect(screen.getByRole("alert").textContent).toBe(t("gap"))
  expect(em.buffer.active.getLine(0)?.translateToString(true)).toBe("A")
})

test("cancel fences a late open, and the next handshake catches up to the latest size without stealing focus", async () => {
  const { em, unmount } = mount()
  const first = deferred<PtySession>()
  const second = deferred<PtySession>()
  client.openPty.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  await act(async () => fireEvent.click(button(t("attach"))))
  const old = options()
  fireEvent.click(button(t("cancel")))
  expect(old.signal?.aborted).toBe(true)
  await act(async () => fireEvent.click(button(t("reconnect"))))
  const field = screen.getByRole("searchbox")
  field.focus()
  em.resize(104, 28)
  em.resize(110, 34)
  const live = session()
  await act(async () => second.resolve(live))
  const stale = session()
  await act(async () => first.resolve(stale))
  expect(stale.close).toHaveBeenCalledOnce()
  expect(stale.resize).not.toHaveBeenCalled()
  expect(live.resize).toHaveBeenCalledExactlyOnceWith(110, 34)
  expect(document.activeElement).toBe(field)
  const dispose = vi.spyOn(em, "dispose")
  unmount()
  expect(live.close).toHaveBeenCalledOnce()
  expect(dispose).toHaveBeenCalledOnce()
  expect(options().signal?.aborted).toBe(true)
})

test("a resize burst keeps only the last waiting size and drops it on detach", async () => {
  const { em } = mount()
  const pty = await attach()
  const first = deferred<void>()
  const last = deferred<void>()
  pty.resize.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  em.resize(90, 30)
  em.resize(100, 31)
  em.resize(110, 32)
  expect(pty.resize).toHaveBeenCalledExactlyOnceWith(90, 30)
  await act(async () => first.resolve())
  expect(pty.resize).toHaveBeenLastCalledWith(110, 32)
  em.resize(120, 33)
  fireEvent.click(button(t("detach")))
  await act(async () => last.resolve())
  expect(pty.resize).toHaveBeenCalledTimes(2)
})

test("offline and job completion remove the paste decision and require a fresh attachment", async () => {
  const { em, rerender } = mount()
  const first = await attach()
  act(() => em.paste("one\ntwo"))
  rerender(page({ offline: true }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(button(t("reconnect")).disabled).toBe(true)
  expect(first.close).toHaveBeenCalledOnce()
  expect(first.input).not.toHaveBeenCalled()
  expect(em.textarea?.readOnly).toBe(true)
  rerender(page())
  expect(client.openPty).toHaveBeenCalledOnce()
  const next = await attach(t("reconnect"))
  act(() => em.paste("three\nfour"))
  rerender(page({ task: { ...job, state: "succeeded" } }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(button(t("closed")).disabled).toBe(true)
  expect(next.input).not.toHaveBeenCalled()
  expect(next.close).toHaveBeenCalledOnce()
  expect(em.textarea?.readOnly).toBe(true)
  rerender(page({ task: { ...job, id: "other" } }))
  await attach()
  expect(options().cursor).toBe(0)
  expect(screen.queryByRole("dialog")).toBeNull()
})

test("only recoverable attachment failures offer reconnect", async () => {
  const { em } = mount()
  client.openPty.mockRejectedValueOnce(new APIError(409, "pty_busy"))
  await act(async () => fireEvent.click(button(t("attach"))))
  expect(screen.getByRole("alert").textContent).toBe(t("pty_busy"))
  expect(em.textarea?.readOnly).toBe(true)
  client.openPty.mockRejectedValueOnce(new APIError(403, "forbidden"))
  await act(async () => fireEvent.click(button(t("reconnect"))))
  expect(screen.getByRole("alert").textContent).toBe(t("forbidden"))
  expect(button(t("closed")).disabled).toBe(true)
  expect(client.invalidate).toHaveBeenCalledExactlyOnceWith(["job", job.id])
})

test("changing devices drops the prior buffer, paste, listeners and byte cursor", async () => {
  const { em, rerender } = mount()
  const first = await attach()
  const old = options()
  await act(async () => old.onData(Uint8Array.of(65), { cursor: 1, truncated: false }))
  const dispose = vi.spyOn(em, "dispose")
  act(() => em.paste("one\ntwo"))
  identity.credentialId = "other"
  rerender(page())
  expect(first.close).toHaveBeenCalledOnce()
  expect(dispose).toHaveBeenCalledOnce()
  expect(screen.queryByRole("dialog")).toBeNull()
  const next = await attach()
  expect(options().cursor).toBe(0)
  await act(async () => old.onData(Uint8Array.of(66), { cursor: 2, truncated: true }))
  expect(screen.queryByRole("alert")).toBeNull()
  fireEvent.click(button(t("output")))
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: t("output") }).value).toBe(
    t("noOutput"),
  )
  expect(next.input).not.toHaveBeenCalled()
})

test("oversize UTF-8 input stays local and bracketed paste preserves exactly the confirmed bytes", async () => {
  const { em } = mount()
  const pty = await attach()
  act(() => em.paste("花".repeat(1366)))
  expect(screen.getByRole("alert").textContent).toBe(t("inputLimit"))
  expect(pty.input).not.toHaveBeenCalled()
  expect(pty.close).not.toHaveBeenCalled()
  const mode = new TextEncoder().encode("\x1b[?2004h")
  await act(async () => options().onData(mode, { cursor: mode.length, truncated: false }))
  act(() => {
    em.paste("one\ntwo")
    em.paste("unexpected\nreplacement")
    em.input("\r")
  })
  expect(screen.getByRole("dialog").querySelector("pre")?.textContent).toBe("one\ntwo")
  fireEvent.click(button(t("close")))
  expect(pty.input).not.toHaveBeenCalled()
  act(() => em.paste("three\nfour"))
  fireEvent.click(button(t("write")))
  expect(pty.input).toHaveBeenCalledExactlyOnceWith("\x1b[200~three\rfour\x1b[201~")
})

test("keyboard users can leave the shell, search after composition and read output on demand", async () => {
  const { em, rerender } = mount()
  const status = screen.getByRole("status")
  const pty = await attach()
  const input = screen.getByRole("textbox", { name: `${t("tty")} — ${t("input")}` })
  expect(document.activeElement).toBe(input)
  expect(status.getAttribute("aria-live")).toBe("polite")
  expect(status.textContent).toContain(t("connected"))
  expect(fireEvent.keyDown(input, { key: "Tab", keyCode: 9, shiftKey: true })).toBe(true)
  expect(pty.input).not.toHaveBeenCalled()
  expect(fireEvent.keyDown(input, { key: "Tab", keyCode: 9 })).toBe(false)
  expect(pty.input).toHaveBeenCalledExactlyOnceWith("\t")
  em.resize(6, 5)
  const data = new TextEncoder().encode("wrapped\r\ntwo")
  await act(async () => options().onData(data, { cursor: data.length, truncated: false }))
  expect(status.textContent).toBe(`${t("tty")} — ${t("connected")}`)
  const field = screen.getByRole("searchbox")
  field.focus()
  fireEvent.change(field, { target: { value: "two" } })
  fireEvent.keyDown(field, { key: "Enter", isComposing: true })
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 })
  expect(em.getSelection()).toBe("")
  fireEvent.keyDown(field, { key: "Enter" })
  expect(em.getSelection()).toBe("two")
  fireEvent.click(button(t("input")))
  expect(document.activeElement).toBe(input)
  fireEvent.click(button(t("output")))
  const output = screen.getByRole<HTMLTextAreaElement>("textbox", { name: t("output") })
  expect(output.readOnly).toBe(true)
  expect(document.activeElement).toBe(output)
  expect(output.value).toBe("wrapped\ntwo")
  await act(async () =>
    options().onData(Uint8Array.of(33), { cursor: data.length + 1, truncated: false }),
  )
  expect(output.value).toBe("wrapped\ntwo")
  fireEvent.click(button(t("close")))
  const locale = await loadLocale("zh-CN")
  rerender(page({ locale }))
  expect(input.getAttribute("aria-label")).toContain(locale.t("input"))
  expect(pty.close).not.toHaveBeenCalled()
  await act(async () => pty.end.resolve({ reason: "exit", cursor: data.length + 1 }))
  expect(status.textContent).toContain(locale.t("closed"))
  fireEvent.click(button(locale.t("output")))
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: locale.t("output") }).value).toBe(
    "wrapped\ntwo!",
  )
})

test("an output gap cannot complete a pre-disconnect character or escape sequence", async () => {
  const { em } = mount()
  const first = await attach()
  const bytes = new TextEncoder().encode("花")
  await act(async () => options().onData(bytes.slice(0, 1), { cursor: 1, truncated: false }))
  await act(async () => first.end.resolve({ reason: "resync", cursor: 1 }))
  const second = await attach(t("reconnect"))
  await act(async () =>
    options().onData(Uint8Array.of(...bytes.slice(1), 65, 27, 91), { cursor: 40, truncated: true }),
  )
  expect(em.buffer.active.getLine(0)?.translateToString(true)).toBe("A")
  expect(second.input).not.toHaveBeenCalled()
  await act(async () => second.end.resolve({ reason: "resync", cursor: 40 }))
  await attach(t("reconnect"))
  expect(options().cursor).toBe(40)
  await act(async () => options().onData(Uint8Array.of(66), { cursor: 100, truncated: true }))
  expect(em.buffer.active.getLine(0)?.translateToString(true)).toBe("B")
})

test("ten Strict Mode mount cycles release each stream, emulator, addon and host observer", async () => {
  const opened = vi.spyOn(Terminal.prototype, "open")
  const disposed = vi.spyOn(Terminal.prototype, "dispose")
  const fit = vi.spyOn(FitAddon.prototype, "dispose")
  const search = vi.spyOn(SearchAddon.prototype, "dispose")
  const unicode = vi.spyOn(Unicode11Addon.prototype, "dispose")
  const observe = vi.spyOn(ResizeObserver.prototype, "observe")
  const disconnect = vi.spyOn(ResizeObserver.prototype, "disconnect")
  for (let i = 0; i < 10; i++) {
    const view = render(page())
    const pty = await attach()
    fireEvent.click(button("Ctrl+D"))
    expect(pty.input).toHaveBeenCalledExactlyOnceWith("\x04")
    view.unmount()
    expect(pty.close).toHaveBeenCalledOnce()
    expect(options().signal?.aborted).toBe(true)
  }
  expect(client.openPty).toHaveBeenCalledTimes(10)
  const count = opened.mock.calls.length
  expect(count).toBeGreaterThanOrEqual(10)
  for (const spy of [disposed, fit, search, unicode]) expect(spy).toHaveBeenCalledTimes(count)
  const hosts = observe.mock.calls.flatMap(([node], i) =>
    node.classList.contains("tty") ? [observe.mock.contexts[i]] : [],
  )
  expect(hosts).toHaveLength(count)
  for (const host of hosts) expect(disconnect.mock.contexts).toContain(host)
})
