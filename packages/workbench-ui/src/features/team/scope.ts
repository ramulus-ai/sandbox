// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useRef, useState } from "react"
import type { Platform } from "../../model/session.ts"
import { type Auth, type Project, page, projectSchema, type TeamRequest } from "./api.ts"

// Session lifetime never restarts on a re-render. Subtract the entire round
// trip from the server's remaining time and cap it to the browser session TTL.
export function sessionDeadline(auth: Auth, requested: number) {
  const observed = auth.serverTime ? Date.parse(auth.serverTime) : requested
  const until = Date.parse(auth.expiresAt ?? "")
  if (!auth.credentialId || !auth.csrfToken || !Number.isFinite(observed) || !Number.isFinite(until))
    return 0
  return requested + Math.min(900000, until - observed)
}

export function useExpired(deadline: number | undefined) {
  const [expired, mark] = useState<number>()
  useEffect(() => {
    if (deadline === undefined) return
    // A backward wall-clock change must not extend an offline session.
    const monotonic = performance.now() + (deadline - Date.now())
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      clearTimeout(timer)
      const remaining = Math.min(deadline - Date.now(), monotonic - performance.now())
      if (remaining <= 0) mark(deadline)
      else timer = setTimeout(check, remaining)
    }
    check()
    document.addEventListener("visibilitychange", check)
    window.addEventListener("pageshow", check)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("pageshow", check)
    }
  }, [deadline])
  return deadline !== undefined && (expired === deadline || deadline <= Date.now())
}

// Pin both SDK and management reads to the browser session that opened the
// view. Never append the precondition to public requests or to another origin.
export function bindSession(platform: Platform, id: string): Platform {
  return {
    ...platform,
    fetch: (input, init) => {
      if (init?.credentials !== "same-origin") return platform.fetch(input, init)
      const url = new URL(input instanceof Request ? input.url : String(input), platform.origin)
      if (url.origin !== platform.origin) throw new TypeError("Unexpected team origin")
      const headers = new Headers(init.headers)
      headers.set("X-Sandbox-Session-Id", id)
      return platform.fetch(input, { ...init, headers })
    },
  }
}

type Directory = {
  projects?: Project[]
  verified?: string
  error?: unknown
  stale: boolean
}
type Mode = "poll" | "recheck" | "invalidate"

async function projects(api: TeamRequest, signal: AbortSignal) {
  const items: Project[] = []
  const ids = new Set<string>()
  let cursor: string | undefined
  do {
    const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""
    const group = await api(`/v2/projects${suffix}`, page(projectSchema), { signal })
    signal.throwIfAborted()
    for (const item of group.items) {
      if (!item.projectId || ids.has(item.projectId)) throw Error("Invalid project page")
      ids.add(item.projectId)
      items.push(item)
    }
    cursor = group.nextCursor
    if (cursor !== undefined && (!cursor || cursor !== group.items.at(-1)?.projectId))
      throw Error("Invalid project cursor")
  } while (cursor)
  return items
}

function transient(e: unknown) {
  if (e instanceof TypeError || (e instanceof DOMException && e.name === "TimeoutError")) return true
  if (!e || typeof e !== "object" || !("status" in e) || typeof e.status !== "number") return false
  return [408, 429].includes(e.status) || e.status >= 500
}

// A network error preserves the current workspace until expiry. An explicit
// denial invalidates the scope before the next read, even while disconnected.
export function useDirectory(api: TeamRequest) {
  const [view, set] = useState<Directory>({ stale: !navigator.onLine })
  const active = useRef<AbortController | null>(null)
  const load = useCallback(
    (mode: Mode = "recheck") => {
      if (mode === "poll" && (active.current || document.hidden || !navigator.onLine)) return
      active.current?.abort()
      active.current = null
      if (mode === "invalidate") set({ stale: true })
      else if (!navigator.onLine) set((old) => ({ ...old, stale: true }))
      if (!navigator.onLine) return
      const ac = new AbortController()
      active.current = ac
      void projects(api, ac.signal)
        .then(
          (items) => {
            if (ac.signal.aborted) return
            set({ projects: items, verified: new Date().toISOString(), stale: false })
          },
          (error: unknown) => {
            if (ac.signal.aborted) return
            set((old) => ({ ...(transient(error) ? old : {}), stale: true, error }))
          },
        )
        .finally(() => {
          if (active.current === ac) active.current = null
        })
    },
    [api],
  )
  useEffect(() => {
    load()
    const timer = setInterval(() => load("poll"), 4000)
    const reconnect = () => load()
    const visible = () => {
      if (!document.hidden) load()
    }
    window.addEventListener("online", reconnect)
    window.addEventListener("offline", reconnect)
    document.addEventListener("visibilitychange", visible)
    return () => {
      active.current?.abort()
      active.current = null
      clearInterval(timer)
      window.removeEventListener("online", reconnect)
      window.removeEventListener("offline", reconnect)
      document.removeEventListener("visibilitychange", visible)
    }
  }, [load])
  return { view, load }
}
