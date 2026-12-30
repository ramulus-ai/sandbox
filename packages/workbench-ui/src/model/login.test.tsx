// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { loadLocale } from "@sandbox/i18n"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import { mountWorkbench } from "../index.tsx"

const locale = await loadLocale("en")
const { t } = locale
const access = "sandbox.access"
const deepLink = "#/w/orchid/runs"
let dispose: (() => void) | undefined

async function start(fetch: typeof window.fetch, restore = false) {
  if (restore) sessionStorage.setItem(access, "earlier")
  history.replaceState(null, "", deepLink)
  const parent = document.body.appendChild(document.createElement("div"))
  await act(async () => {
    const unmount = mountWorkbench(parent, { origin: location.origin, locale, fetch })
    dispose = () => {
      act(unmount)
      parent.remove()
    }
  })
}
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  localStorage.clear()
  document.documentElement.style.removeProperty("--viewport")
  document.documentElement.style.removeProperty("--dialog-inset")
  history.replaceState(null, "", "#/")
})

const pair = () => screen.getByRole("button", { name: t("pair") })
const challenge = () =>
  Response.json(
    {
      code: "ABCD1234",
      verifier: "synthetic",
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    },
    { status: 201 },
  )
const delayed = () => {
  let reply!: (response: Response) => void
  const result = new Promise<Response>((resolve) => {
    reply = resolve
  })
  return { reply, result }
}

test("the sign-in viewport tracks the keyboard and restores its host's style on unmount", async () => {
  const visual = Object.assign(new EventTarget(), { height: 620 })
  vi.stubGlobal("visualViewport", visual)
  const style = document.documentElement.style
  style.setProperty("--viewport", "900px")
  const height = () => style.getPropertyValue("--viewport")
  await start(vi.fn())
  expect(height()).toBe("620px")
  const field = screen.getByLabelText(t("token"))
  field.focus()
  vi.spyOn(field, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 312, 200, 44))
  const reveal = vi.spyOn(field, "scrollIntoView")
  visual.height = 340
  visual.dispatchEvent(new Event("resize"))
  expect(height()).toBe("340px")
  await waitFor(() => expect(reveal).toHaveBeenCalledOnce())
  visual.dispatchEvent(new Event("resize"))
  field.blur()
  await new Promise(requestAnimationFrame)
  expect(reveal).toHaveBeenCalledOnce()
  visual.height = 0
  fireEvent(window, new Event("resize"))
  expect(height()).toBe(`${window.innerHeight}px`)
  dispose?.()
  dispose = undefined
  visual.height = 360
  visual.dispatchEvent(new Event("resize"))
  expect(height()).toBe("900px")
})

test("a keyboard can pan the visible dialog without resizing its layout viewport", async () => {
  vi.stubGlobal("innerHeight", 390)
  const visual = Object.assign(new EventTarget(), { height: 210, offsetTop: 0, scale: 1 })
  vi.stubGlobal("visualViewport", visual)
  const style = document.documentElement.style
  const inset = () => style.getPropertyValue("--dialog-inset")
  style.setProperty("--dialog-inset", "4px 8px")
  await start(vi.fn())
  expect(inset()).toBe("0px 180px")
  visual.offsetTop = 38
  visual.dispatchEvent(new Event("scroll"))
  expect(inset()).toBe("38px 142px")
  visual.scale = 2
  visual.dispatchEvent(new Event("resize"))
  expect(inset()).toBe("0px 0px")
  visual.scale = 1
  visual.height = 390
  visual.offsetTop = 0
  visual.dispatchEvent(new Event("resize"))
  expect(inset()).toBe("0px 0px")
  dispose?.()
  dispose = undefined
  visual.offsetTop = 22
  visual.dispatchEvent(new Event("scroll"))
  expect(inset()).toBe("4px 8px")
})

test("a trailing IME Enter cannot submit the token, active composition remains native", async () => {
  const request = vi.fn()
  await start(request)
  const field = screen.getByLabelText(t("token"))
  fireEvent.change(field, { target: { value: "synthetic" } })
  expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 229, isComposing: true })).toBe(true)
  expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 229 })).toBe(false)
  expect(fireEvent.keyDown(field, { key: "Enter", keyCode: 13 })).toBe(true)
  expect(request).not.toHaveBeenCalled()
})

test.each([
  [410, "pairing_expired"],
  [429, "pairLimit"],
  [503, "pairUnavailable"],
] as const)("pairing status %i offers recovery and a single focused retry", async (status, key) => {
  const request = vi.fn(async () => Response.json({}, { status }))
  await start(request)
  fireEvent.click(pair())
  expect((await screen.findByRole("alert", {}, { timeout: 3500 })).textContent).toContain(t(key))
  expect(request).toHaveBeenCalledOnce()
  expect(document.activeElement).toBe(pair())
  expect(sessionStorage.getItem(access)).toBeNull()
})
test("returning from a hidden tab drops an expired code without starting a second challenge", async () => {
  const request = vi.fn(async () => challenge())
  await start(request)
  fireEvent.click(pair())
  const code = await screen.findByRole(
    "heading",
    { name: `${t("pairCode")} A B C D 1 2 3 4` },
    { timeout: 3500 },
  )
  expect(document.activeElement).toBe(code)
  expect(document.getElementById(code.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
    t("pairHelp"),
  )
  expect(screen.getByRole("timer").getAttribute("aria-live")).toBe("off")
  const choice = screen.getByRole("switch")
  choice.focus()
  fireEvent.click(choice)
  fireEvent.keyDown(choice, { key: "Escape", isComposing: true })
  fireEvent.keyDown(choice, { key: "Escape", keyCode: 229 })
  fireEvent(document, new Event("visibilitychange"))
  expect(document.activeElement).toBe(choice)
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000)
  fireEvent(document, new Event("visibilitychange"))
  expect((await screen.findByRole("alert")).textContent).toContain(t("pairing_expired"))
  expect(code.isConnected).toBe(false)
  expect(document.activeElement).toBe(pair())
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true")
  expect(request).toHaveBeenCalledOnce()
})
test.each(["escape", "pagehide"])("a pending code request can be dismissed by %s", async (reason) => {
  const pending = delayed()
  const request = vi.fn((_url: unknown, _init?: RequestInit) => pending.result)
  await start(request)
  fireEvent.click(pair())
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  expect(document.activeElement).toBe(screen.getByRole("button", { name: t("cancel") }))
  if (reason === "escape") fireEvent.keyDown(document, { key: "Escape" })
  else fireEvent(window, new Event("pagehide"))
  await act(async () => pending.reply(challenge()))
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(document.activeElement).toBe(pair())
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.queryByRole("timer")).toBeNull()
})

test("a transient failure keeps the route for an explicit retry, then denial clears it", async () => {
  const codes = [503, 408, 429, 401]
  const request = vi.fn(async () => Response.json({}, { status: codes.shift() ?? 500 }))
  await start(request, true)
  for (let n = 1; n <= 3; n++) {
    expect((await screen.findByRole("alert")).textContent).toBe(t("deviceRetry"))
    expect(request).toHaveBeenCalledTimes(n)
    expect(sessionStorage.getItem(access)).toBe("earlier")
    expect(location.hash).toBe(deepLink)
    fireEvent.click(screen.getByRole("button", { name: t("retry") }))
  }
  await screen.findByText(t("unauthorized"))
  expect(sessionStorage.getItem(access)).toBeNull()
  expect(location.hash).toBe("#/")
  expect(request).toHaveBeenCalledTimes(4)
})

const identity = (id: string, expires?: number) =>
  Response.json({
    version: "v1",
    admin: false,
    credentialId: id,
    credentialExpiresAt: expires === undefined ? undefined : new Date(expires).toISOString(),
    features: [],
    network: "none",
    image: "local",
    isolation: "docker",
    runnerReady: false,
    backupOnline: false,
    backupConfigured: false,
    limits: {
      cpus: 1,
      memoryMB: 512,
      timeoutSeconds: 60,
      outputBytes: 1024,
      volumeBytes: 1024,
      volumes: 3,
      concurrent: 1,
    },
    sourceUrl: "/source.tar.gz",
  })

function otherTab() {
  const sent = vi.fn()
  let deliver: (id: string) => void
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      onmessage: ((event: MessageEvent) => void) | undefined
      postMessage = sent
      constructor(name: string) {
        if (name === "sandbox.auth")
          deliver = (logout) => this.onmessage?.(new MessageEvent("message", { data: { logout } }))
      }
      close() {
        this.onmessage = undefined
      }
    },
  )
  return { sent, signOut: (id: string) => act(() => deliver(id)) }
}

test("a late restored identity cannot overwrite a different sign-in or change its scope", async () => {
  const pending = delayed()
  let first: AbortSignal | undefined
  const request = vi.fn(async (url: Parameters<typeof window.fetch>[0], init?: RequestInit) => {
    if (!String(url).endsWith("/info")) return Response.json({ items: [] })
    if (first) return identity("later")
    first = init?.signal ?? undefined
    return pending.result
  })
  await start(request, true)
  await waitFor(() => expect(first).toBeDefined())
  expect(request).toHaveBeenCalledOnce()
  expect(screen.queryByLabelText(t("token"))).toBeNull()
  fireEvent.click(screen.getByText(t("differentLogin")))
  await waitFor(() => expect(first?.aborted).toBe(true))
  expect(document.activeElement).toBe(pair())
  expect(location.hash).toBe("#/")
  expect(sessionStorage.getItem(access)).toBeNull()
  fireEvent.change(screen.getByLabelText(t("token")), { target: { value: "later" } })
  fireEvent.click(screen.getByRole("switch"))
  fireEvent.click(screen.getByRole("button", { name: t("login") }))
  await waitFor(() => expect(sessionStorage.getItem(access)).toBe("later"))
  await act(async () => pending.reply(identity("earlier")))
  expect(sessionStorage.getItem(access)).toBe("later")
  expect(localStorage.getItem(access)).toBeNull()
})

test.each(["pageshow", "visibilitychange"])(
  "an offline device past its deadline returns to sign-in on %s",
  async (event) => {
    const tab = otherTab()
    const expires = Date.now() + 60_000
    const request = vi.fn(async (url: Parameters<typeof window.fetch>[0]) =>
      String(url).endsWith("/info") ? identity("orchid", expires) : Response.json({ items: [] }),
    )
    await start(request, true)
    const nav = await screen.findByRole("navigation", { name: "Sandbox" }, { timeout: 3500 })
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    fireEvent(window, new Event("offline"))
    expect(nav.isConnected).toBe(true)
    vi.spyOn(Date, "now").mockReturnValue(expires)
    fireEvent(event === "pageshow" ? window : document, new Event(event))
    expect(nav.isConnected).toBe(false)
    expect(screen.getByRole("alert").textContent).toBe(t("unauthorized"))
    expect(document.activeElement).toBe(pair())
    expect(location.hash).toBe("#/")
    expect(sessionStorage.getItem(access)).toBeNull()
    expect(sessionStorage.getItem("sandbox.last.orchid")).toBeNull()
    expect(tab.sent.mock.calls).toEqual([[{ logout: "orchid" }]])
  },
)

test("a paired device expires on elapsed time even if the clock moves back and broadcasting fails", async () => {
  const tab = otherTab()
  tab.sent.mockImplementation(() => {
    throw new DOMException("Channel closed", "InvalidStateError")
  })
  const startPairing = delayed()
  const request = vi.fn(async (url: Parameters<typeof window.fetch>[0]) => {
    if (String(url).endsWith("/pairing/start")) return startPairing.result
    if (String(url).endsWith("/pairing/poll")) return Response.json({ token: "synthetic" })
    if (String(url).endsWith("/info")) return identity("orchid", Date.now() + 1000)
    return Response.json({ items: [] })
  })
  await start(request)
  fireEvent.click(pair())
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  vi.useFakeTimers()
  try {
    await act(async () => startPairing.reply(challenge()))
    fireEvent.click(screen.getByRole("switch"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(sessionStorage.getItem(access)).toBe("synthetic")
    vi.setSystemTime(Date.now() - 60_000)
    act(() => {
      vi.advanceTimersByTime(999)
    })
    expect(sessionStorage.getItem(access)).toBe("synthetic")
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(sessionStorage.getItem(access)).toBeNull()
    expect(screen.getByRole("alert").textContent).toBe(t("unauthorized"))
    expect(tab.sent).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

test("a restore response already past expiry cannot open a workspace", async () => {
  const request = vi.fn(async () => identity("orchid", Date.now() - 1))
  await start(request, true)
  await waitFor(() => expect(location.hash).toBe("#/"))
  expect(screen.getByRole("alert").textContent).toBe(t("unauthorized"))
  expect(sessionStorage.getItem(access)).toBeNull()
  expect(request).toHaveBeenCalledOnce()
})

test("another tab signing out during restore wins over a late success, including after retry", async () => {
  const tab = otherTab()
  const pending = delayed()
  const request = vi.fn(async () => pending.result)
  await start(request, true)
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  tab.signOut("orchid")
  await act(async () => pending.reply(Response.json({}, { status: 503 })))
  request.mockResolvedValueOnce(identity("orchid"))
  fireEvent.click(screen.getByRole("button", { name: t("retry") }))
  await waitFor(() => expect(location.hash).toBe("#/"))
  expect(pair()).toBe(document.activeElement)
  expect(sessionStorage.getItem(access)).toBeNull()
  expect(tab.sent).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(2)
})

test("sign-out interrupts manual login without blocking a fresh sign-in to the same device", async () => {
  const tab = otherTab()
  const pending = delayed()
  const request = vi.fn(async (url: Parameters<typeof window.fetch>[0]) =>
    String(url).endsWith("/info") ? identity("orchid") : Response.json({ items: [] }),
  )
  request.mockReturnValueOnce(pending.result)
  await start(request)
  const field = screen.getByLabelText<HTMLInputElement>(t("token"))
  function submit() {
    fireEvent.change(field, { target: { value: "synthetic" } })
    fireEvent.click(screen.getByRole("button", { name: t("login") }))
  }
  fireEvent.click(screen.getByRole("switch"))
  submit()
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  tab.signOut("orchid")
  await act(async () => pending.reply(identity("orchid")))
  expect(field.value).toBe("")
  expect(sessionStorage.getItem(access)).toBeNull()
  expect(location.hash).toBe("#/")
  submit()
  await screen.findByRole("navigation", { name: "Sandbox" }, { timeout: 3500 })
  expect(sessionStorage.getItem(access)).toBe("synthetic")
  expect(tab.sent).not.toHaveBeenCalled()
})

test("a sign-out only affects the matching device and is never echoed", async () => {
  const tab = otherTab()
  const pending = delayed()
  const request = vi.fn(async (url: Parameters<typeof window.fetch>[0]) =>
    String(url).endsWith("/info") ? pending.result : Response.json({ items: [] }),
  )
  await start(request, true)
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  tab.signOut("other")
  await act(async () => pending.reply(identity("orchid")))
  const nav = await screen.findByRole("navigation", { name: "Sandbox" }, { timeout: 3500 })
  tab.signOut("other")
  expect(nav.isConnected).toBe(true)
  expect(sessionStorage.getItem(access)).toBe("earlier")
  tab.signOut("orchid")
  expect(nav.isConnected).toBe(false)
  expect(location.hash).toBe("#/")
  expect(sessionStorage.getItem(access)).toBeNull()
  expect(tab.sent).not.toHaveBeenCalled()
})
