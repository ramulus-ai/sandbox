// SPDX-License-Identifier: AGPL-3.0-only

import { loadLocale, type Preference } from "@sandbox/i18n"
import { StrictMode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { Login } from "./features/Login.tsx"
import { LocaleContext, storeValue, type Theme } from "./model/locale.tsx"
import { authenticate, type Platform, type Session } from "./model/session.ts"
import { lazy, Panel } from "./ui/Controls.tsx"

const Shell = lazy(() => import("./shell/Shell.tsx"))
const Team = lazy(() => import("./features/team/Team.tsx"))

export type { Platform }

function Application({ platform }: { platform: Platform }) {
  const [locale, setLocale] = useState(platform.locale)
  const [theme, changeTheme] = useState<Theme>(() => {
    const v = storeValue("localStorage", "sandbox.theme")
    return v === "dark" || v === "light" ? v : "system"
  })
  const [languageError, languageFailed] = useState(false)
  const counter = useRef(0)
  const chooseLanguage = useCallback(async (p: Preference) => {
    const revision = ++counter.current
    try {
      const lang = await loadLocale(p)
      if (revision === counter.current) {
        storeValue("localStorage", "sandbox.language", p)
        setLocale(lang)
        languageFailed(false)
      }
    } catch {
      if (revision === counter.current) languageFailed(true)
    }
  }, [])
  useEffect(() => {
    document.documentElement.lang = locale.lang
    const follow = () => {
      if (locale.preference === "system") void chooseLanguage("system")
    }
    window.addEventListener("languagechange", follow)
    return () => window.removeEventListener("languagechange", follow)
  }, [locale, chooseLanguage])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    storeValue("localStorage", "sandbox.theme", theme)
  }, [theme])
  const team = document.querySelector('meta[name="sandbox-mode"]')?.getAttribute("content") === "team"
  const secure =
    location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
  const [resume, setResume] = useState<"checking" | "retry" | undefined>(() =>
    !team && secure && storeValue("sessionStorage", "sandbox.access") ? "checking" : undefined,
  )
  const reconnect = useRef<AbortController | undefined>(undefined)
  const [session, setSession] = useState<Session>()
  const live = useRef<Session | undefined>(undefined)
  const attempt = useRef(0)
  const [expired, setExpired] = useState(false)
  const channel = useRef<BroadcastChannel | undefined>(undefined)
  const pendingSignOuts = useRef<Set<string> | undefined>(undefined)
  const logout = useCallback((notify: boolean, expired = false) => {
    reconnect.current?.abort()
    pendingSignOuts.current = undefined
    setResume(undefined)
    attempt.current++
    const old = live.current
    if (old && notify) {
      try {
        channel.current?.postMessage({ logout: old.identity.credentialId })
      } catch {
        // A closed channel must not prevent local sign-out.
      }
    }
    old?.signOut()
    live.current = undefined
    storeValue("sessionStorage", "sandbox.access", null)
    history.replaceState(null, "", "#/")
    setSession(undefined)
    setExpired(expired)
  }, [])
  const connect = useCallback(
    async (token: string, remember: boolean, signal?: AbortSignal) => {
      const id = ++attempt.current
      // A remembered login can take several retries to learn its credential ID.
      const signedOut = pendingSignOuts.current ?? new Set<string>()
      pendingSignOuts.current = signedOut
      let next: Session
      try {
        next = await authenticate(
          platform,
          token,
          remember,
          () => {
            if (id === attempt.current && live.current) logout(true, true)
          },
          signal,
        )
      } catch (error) {
        if (id === attempt.current && !reconnect.current) pendingSignOuts.current = undefined
        throw error
      }
      if (signal?.aborted || id !== attempt.current) {
        next.dispose()
        return
      }
      pendingSignOuts.current = undefined
      live.current?.dispose()
      live.current = next
      const { credentialId, credentialExpiresAt } = next.identity
      if (signedOut.has(credentialId)) return logout(false)
      if (credentialExpiresAt && !(Date.parse(credentialExpiresAt) > Date.now()))
        return logout(true, true)
      setResume(undefined)
      setSession(next)
    },
    [logout, platform],
  )
  useEffect(() => {
    if (!session?.identity.credentialExpiresAt) return
    const deadline = Date.parse(session.identity.credentialExpiresAt)
    const monotonic = performance.now() + (deadline - Date.now())
    let timer: number
    function check() {
      clearTimeout(timer)
      if (live.current !== session) return
      const remaining = Math.min(deadline - Date.now(), monotonic - performance.now())
      if (remaining <= 0) return logout(true, true)
      // Device grants can outlast the browser's signed 32-bit timer delay.
      timer = window.setTimeout(check, Math.min(Math.ceil(remaining), 2_147_483_647))
    }
    check()
    document.addEventListener("visibilitychange", check)
    window.addEventListener("pageshow", check)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("pageshow", check)
    }
  }, [session, logout])
  useEffect(() => {
    try {
      const c = new BroadcastChannel("sandbox.auth")
      channel.current = c
      c.onmessage = (e) => {
        const id = e.data?.logout
        if (typeof id !== "string") return
        if (id === live.current?.identity.credentialId) logout(false)
        else pendingSignOuts.current?.add(id)
      }
    } catch {
      /* optional */
    }
    return () => {
      channel.current?.close()
      channel.current = undefined
      attempt.current++
      live.current?.dispose()
    }
  }, [logout])
  useEffect(() => {
    if (resume !== "checking" || team || !secure) return
    const token = storeValue("sessionStorage", "sandbox.access")
    if (!token) {
      setResume(undefined)
      return
    }
    const ac = new AbortController()
    reconnect.current = ac
    queueMicrotask(() => {
      if (ac.signal.aborted) return
      void connect(token, true, ac.signal).catch((error: unknown) => {
        if (ac.signal.aborted) return
        const status = error && typeof error === "object" && "status" in error ? error.status : null
        if (
          typeof status === "number" &&
          (status === 0 || status === 408 || status === 429 || status >= 500)
        ) {
          setResume("retry")
        } else {
          logout(false, true)
        }
      })
    })
    return () => {
      ac.abort()
      reconnect.current = undefined
    }
  }, [connect, team, secure, logout, resume])
  useLayoutEffect(() => {
    const style = document.documentElement.style
    const previous = style.getPropertyValue("--viewport")
    const previousInset = style.getPropertyValue("--dialog-inset")
    const visual = window.visualViewport
    let frame: number | undefined
    // A fixed dialog is positioned against the layout viewport. A keyboard can
    // shrink or pan only the visual viewport. Leave pinch zoom under user control.
    function positionDialogs() {
      const inset = visual && visual.height > 0 && !(visual.scale > 1)
      const top = inset ? Math.max(0, visual.offsetTop ?? 0) : 0
      const bottom = inset ? Math.max(0, window.innerHeight - visual.height - top) : 0
      style.setProperty("--dialog-inset", `${top}px ${bottom}px`)
    }
    function measure() {
      const height = visual?.height || window.innerHeight
      style.setProperty("--viewport", `${height}px`)
      positionDialogs()
      if (frame !== undefined) cancelAnimationFrame(frame)
      const field = document.activeElement
      if (
        !(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) ||
        !field.closest(".login, dialog, .terminal form") ||
        (visual?.scale ?? 1) > 1
      )
        return
      // A software keyboard can shrink the viewport after the browser has scrolled to focus.
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (document.activeElement !== field) return
        const rect = field.getBoundingClientRect()
        const top = visual?.offsetTop ?? 0
        const body = field.closest(".modal-body")
        const clip = body?.getBoundingClientRect()
        const footer = field.form?.querySelector(":scope > footer")?.getBoundingClientRect()
        const start = Math.max(top, clip?.top ?? top)
        const end = Math.min(top + height, clip?.bottom ?? Infinity, footer?.top ?? Infinity)
        if (rect.top < start + 8 || rect.bottom > end - 8)
          field.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
      })
    }
    measure()
    window.addEventListener("resize", measure)
    visual?.addEventListener("resize", measure)
    visual?.addEventListener("scroll", positionDialogs)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      window.removeEventListener("resize", measure)
      visual?.removeEventListener("resize", measure)
      visual?.removeEventListener("scroll", positionDialogs)
      if (previousInset) style.setProperty("--dialog-inset", previousInset)
      else style.removeProperty("--dialog-inset")
      if (previous) style.setProperty("--viewport", previous)
      else style.removeProperty("--viewport")
    }
  }, [])
  return (
    <LocaleContext.Provider value={{ ...locale, theme, chooseTheme: changeTheme, chooseLanguage }}>
      {languageError && (
        <div role="alert">
          <button type="button" onClick={() => languageFailed(false)}>
            {locale.t("chunkError")}
          </button>
        </div>
      )}
      <Panel>
        {team && secure ? (
          <Team platform={platform} />
        ) : session ? (
          <Shell session={session} logout={() => logout(true)} />
        ) : (
          <Login
            platform={platform}
            connect={connect}
            expired={expired}
            secure={secure}
            resume={
              resume && {
                state: resume,
                retry: () => setResume("checking"),
                different: () => logout(false),
              }
            }
          />
        )}
      </Panel>
    </LocaleContext.Provider>
  )
}
export function mountWorkbench(node: HTMLElement, platform: Platform) {
  const root = createRoot(node)
  // After compositionend, a trailing IME key can still clear a search, close a
  // dialog, submit a form or insert a newline in a command or line-terminal draft.
  function protectInput(event: KeyboardEvent) {
    const field = event.target
    if (event.isComposing || event.keyCode !== 229) return
    if (!(field instanceof HTMLInputElement || (field instanceof HTMLTextAreaElement && field.form)))
      return
    if (
      (event.key === "Escape" && (field.type === "search" || field.closest("dialog"))) ||
      (event.key === "Enter" && field.form)
    )
      event.preventDefault()
  }
  node.addEventListener("keydown", protectInput)
  root.render(
    <StrictMode>
      <Application platform={platform} />
    </StrictMode>,
  )
  return () => {
    node.removeEventListener("keydown", protectInput)
    root.unmount()
  }
}
