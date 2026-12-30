// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { loadLocale } from "@sandbox/i18n"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { LocaleContext } from "../../model/locale.tsx"
import { bindSession, sessionDeadline } from "./scope.ts"
import Team from "./Team.tsx"

const locale = await loadLocale("en")
const ui = { ...locale, chooseTheme: vi.fn(), chooseLanguage: vi.fn(), theme: "system" as const }
const user = {
  authenticated: true,
  providers: [],
  csrfToken: "synthetic",
  credentialId: "id-1",
  serverTime: "2026-01-01T00:00:00Z",
  expiresAt: "2026-01-01T00:10:00Z",
}
const project = (name: string, version = "one") => ({
  projectId: name.toLowerCase(),
  name,
  organizationId: "space",
  roles: ["developer"],
  permissions: ["runs:submit", "runs:read"],
  volumeIds: [],
  backupIds: [],
  revision: "1",
  authzVersion: version,
})
const garden = project("Garden")
const desk = project("Desk")
const projects = () => Response.json({ items: [desk, garden] })
const button = () => screen.getByRole("button", { name: "Run a task" }) as HTMLButtonElement
const input = () => screen.getByLabelText("Command and arguments") as HTMLInputElement
const tick = (ms = 1) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
const online = (value: boolean) => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value })
  fireEvent(window, new Event(value ? "online" : "offline"))
}
async function mount(read: (path: string) => Response | Promise<Response>, session = user) {
  const requests: { path: string; headers: Headers }[] = []
  const send: typeof fetch = async (url, init) => {
    const path = String(url)
    requests.push({ path, headers: new Headers(init?.headers) })
    if (path === "/auth/session") return Response.json(session)
    return read(path)
  }
  const platform = { origin: location.origin, locale, fetch: send }
  const view = render(
    <StrictMode>
      <LocaleContext.Provider value={ui}>
        <Team platform={platform} />
      </LocaleContext.Provider>
    </StrictMode>,
  )
  await tick()
  return { requests, view }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse("2026-01-01T02:00:00Z"))
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, "onLine")
  sessionStorage.clear()
})

test("a transient refresh keeps the same command editor read-only until a full scope succeeds", async () => {
  let failure = false
  const { requests } = await mount(() =>
    failure ? Response.json({ error: { code: "state_unavailable" } }, { status: 503 }) : projects(),
  )
  const draft = input()
  fireEvent.change(draft, { target: { value: "echo 草稿" } })
  failure = true
  await tick(4000)
  expect(screen.getByRole("status").textContent).toContain("Offline")
  expect(button().disabled).toBe(true)
  expect(input()).toBe(draft)
  expect(input().value).toBe("echo 草稿")
  if (!draft.form) throw Error("Run form not mounted")
  fireEvent.submit(draft.form)
  await tick()
  expect(requests.every((r) => r.path === "/auth/session" || r.path === "/v2/projects")).toBe(true)
  failure = false
  fireEvent.click(screen.getByText("Retry"))
  await tick()
  expect(input()).toBe(draft)
  expect(input().value).toBe("echo 草稿")
  expect(button().disabled).toBe(false)
  expect(
    requests
      .filter((r) => r.path === "/v2/projects")
      .every((r) => r.headers.get("X-Sandbox-Session-Id") === "id-1"),
  ).toBe(true)
  expect(JSON.stringify(sessionStorage)).not.toContain("草稿")
})

test("expiry removes data during a disconnect and never relies on the client wall clock matching the issuer", async () => {
  const { requests } = await mount(projects, { ...user, expiresAt: "2026-01-01T00:00:02Z" })
  const before = requests.length
  fireEvent.change(input(), { target: { value: "private draft" } })
  online(false)
  expect(button().disabled).toBe(true)
  await tick(2100)
  expect(screen.queryByText("Desk")).toBeNull()
  expect(screen.queryByDisplayValue("private draft")).toBeNull()
  expect(screen.getByRole("alert").textContent).toContain("expired")
  expect(requests).toHaveLength(before)
  expect(sessionDeadline({ ...user, expiresAt: "invalid" }, 1)).toBe(0)
  expect(sessionDeadline({ ...user, expiresAt: "2027-01-01T00:00:00Z" }, 1)).toBe(900001)
})

test("a late read cannot overwrite a newer project snapshot or restore a revoked draft", async () => {
  let resolve!: (response: Response) => void
  const held = new Promise<Response>((done) => {
    resolve = done
  })
  let phase = 0
  let pending = 0
  await mount(() => {
    if (phase === 1) {
      pending++
      return held
    }
    return phase === 2 ? Response.json({ items: [project("Desk", "two")] }) : projects()
  })
  fireEvent.change(input(), { target: { value: "old draft" } })
  phase = 1
  await tick(9000)
  expect(pending).toBe(1)
  online(false)
  phase = 2
  online(true)
  await tick()
  expect(input().value).toBe("")
  resolve(projects())
  await tick()
  expect(screen.queryByText("Garden")).toBeNull()
  expect(input().value).toBe("")
})

test("a different credential cannot restore the previous session's project", async () => {
  const first = await mount(projects)
  fireEvent.click(screen.getByText("Garden"))
  expect(screen.getByRole("heading").textContent).toBe("Garden")
  first.view.unmount()
  const second = await mount(projects)
  expect(screen.getByRole("heading").textContent).toBe("Garden")
  second.view.unmount()
  await mount(projects, { ...user, credentialId: "id-2" })
  expect(screen.getByRole("heading").textContent).toBe("Desk")
})

test("forbidden results and malformed continuation pages fail closed", async () => {
  let phase = 0
  await mount(() => {
    if (phase === 1) return Response.json({ error: { code: "forbidden" } }, { status: 403 })
    if (phase === 2) return Response.json({ items: [desk], nextCursor: "desk" })
    return projects()
  })
  expect(input()).toBeTruthy()
  for (phase of [1, 2]) {
    await tick(4000)
    expect(screen.queryByText("Desk")).toBeNull()
    expect(screen.queryByText("Garden")).toBeNull()
    expect(screen.getByText("Retry")).toBeTruthy()
  }
})

test("only the same-origin cookie path gets a session precondition", async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}))
  const platform = bindSession({ origin: location.origin, locale, fetch: send }, "id-3")
  await platform.fetch(`${location.origin}/v2/projects`, { credentials: "same-origin" })
  await platform.fetch("/public", { credentials: "omit" })
  expect(new Headers(send.mock.calls[0]?.[1]?.headers).get("X-Sandbox-Session-Id")).toBe("id-3")
  expect(new Headers(send.mock.calls[1]?.[1]?.headers).has("X-Sandbox-Session-Id")).toBe(false)
  expect(() => platform.fetch("https://other.example/public", { credentials: "same-origin" })).toThrow()
  expect(send).toHaveBeenCalledTimes(2)
})

test("team shortcuts wait for composition and accept only an intentional shortcut while online", async () => {
  await mount(projects)
  const field = input()
  const form = field.form
  if (!form) throw Error("Missing form")
  const send = vi.spyOn(form, "requestSubmit").mockImplementation(() => {})
  const enter = (more: KeyboardEventInit) => fireEvent.keyDown(field, { key: "Enter", ...more })
  enter({ isComposing: true, ctrlKey: true })
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229, metaKey: true })
  enter({ metaKey: true, repeat: true })
  enter({ ctrlKey: true, altKey: true })
  enter({ shiftKey: true, metaKey: true })
  enter({ ctrlKey: true, metaKey: true })
  expect(send).not.toHaveBeenCalled()
  enter({ ctrlKey: true })
  enter({ metaKey: true })
  expect(send).toHaveBeenCalledTimes(2)
  online(false)
  enter({ ctrlKey: true })
  expect(send).toHaveBeenCalledTimes(2)
})

test("a late aborted 401 cannot clear the verified session", async () => {
  let resolve!: (response: Response) => void
  const held = new Promise<Response>((done) => {
    resolve = done
  })
  let wait = false
  const { requests } = await mount(() => (wait ? held : projects()))
  const editor = input()
  const before = requests.filter((r) => r.path === "/auth/session").length
  wait = true
  await tick(4000)
  online(false)
  wait = false
  online(true)
  await tick()
  resolve(Response.json({ error: { code: "unauthorized" } }, { status: 401 }))
  await tick()
  expect(input()).toBe(editor)
  expect(requests.filter((r) => r.path === "/auth/session")).toHaveLength(before)
})

test("a live 401 resets the old session even when the issuer reports the same subject", async () => {
  let changed = false
  await mount(() => {
    if (!changed) return projects()
    changed = false
    return Response.json({ error: { code: "session_changed" } }, { status: 401 })
  })
  const editor = input()
  fireEvent.change(editor, { target: { value: "removed" } })
  changed = true
  await tick(4010)
  expect(input()).not.toBe(editor)
  expect(input().value).toBe("")
})

test("moving the device clock back cannot extend an offline grant", async () => {
  await mount(projects, { ...user, expiresAt: "2026-01-01T00:00:02Z" })
  online(false)
  vi.setSystemTime(Date.now() - 3600000)
  await tick(2100)
  expect(screen.queryByText("Garden")).toBeNull()
  expect(screen.getByRole("alert").textContent).toContain("expired")
})
