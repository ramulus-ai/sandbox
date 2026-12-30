// SPDX-License-Identifier: AGPL-3.0-only

import type { Locale } from "@sandbox/i18n"
import type { Info, JobIntent, Receipt, SandboxClient, TerminalDecoder, TrackPhase } from "@sandbox/sdk"
import { createStore } from "zustand/vanilla"
import { storeValue } from "./locale.tsx"
export type Platform = { origin: string; locale: Locale; fetch: typeof fetch }
export type Draft = {
  text: string
  original: string
  etag: string
  path: string
  volumeId: string
  selection?: { anchor: number; head: number }
}
export type Intent = { volumeId?: string | undefined; sample?: boolean; again?: JobIntent }
export type Dialog =
  | { kind: "new" | "sample" | "import" | "external" | "grant" | "search" }
  | { kind: "run"; intent: Intent }
export type LineSession = {
  text: string
  decoder: TerminalDecoder
  started?: boolean
  closed?: boolean
  draft?: string
  sending?: boolean
  queued?: boolean
  error?: unknown
  unresolved?: Receipt | undefined
  dismissed?: string
}
export type State = {
  dialog?: Dialog | undefined
  file?: string | undefined
  draft?: Draft | undefined
  directories: Map<string, { dir: string; filter: string }>
  recent: string[]
  receipts: Receipt[]
  lines: Map<string, LineSession>
  history: Map<string, JobIntent>
  offline: boolean
  confirmed: number
  selectedOp?: string
}
function sessionState() {
  return createStore<State>(() => ({
    receipts: [],
    directories: new Map(),
    history: new Map(),
    lines: new Map(),
    recent: [],
    offline: false,
    confirmed: Date.now(),
  }))
}
export type Session = {
  client: SandboxClient
  identity: Info
  store: ReturnType<typeof sessionState>
  dispose: () => void
  signOut: () => void
  active: () => boolean
  remembered: boolean
  forget: (key: string) => void
}
export async function authenticate(
  platform: Platform,
  token: string,
  remember: boolean,
  expired: () => void,
  signal?: AbortSignal,
): Promise<Session> {
  signal?.throwIfAborted()
  const { SandboxClient } = await import("@sandbox/sdk")
  signal?.throwIfAborted()
  const store = sessionState()
  let disposed = false
  let scope = ""
  function persist(receipts: Receipt[]) {
    if (disposed || !scope) return
    store.setState({ receipts })
    storeValue("sessionStorage", scope, receipts.length ? JSON.stringify(receipts) : null)
  }
  function forget(key: string) {
    persist(store.getState().receipts.filter((row) => row.key !== key))
  }
  function track(phase: TrackPhase, entry: Receipt) {
    if (phase === "accepted" || phase === "rejected") {
      forget(entry.key)
      return
    }
    persist([entry, ...store.getState().receipts.filter((row) => row.key !== entry.key)])
  }
  const client = new SandboxClient(token, {
    baseUrl: platform.origin,
    fetch: platform.fetch,
    expired: () => {
      if (!disposed) expired()
    },
    track,
  })
  try {
    const identity = await client.info(signal ? { signal } : {})
    // A late reply must not restore a superseded identity to this tab.
    signal?.throwIfAborted()
    scope = "sandbox.pending." + identity.credentialId
    try {
      const pending: Receipt[] = JSON.parse(storeValue("sessionStorage", scope) ?? "[]")
      store.setState({
        receipts: pending.filter(
          (p) =>
            p.origin === platform.origin &&
            p.credentialId === identity.credentialId &&
            /^[a-zA-Z0-9_.:-]{8,128}$/.test(p.key),
        ),
      })
    } catch {
      /* invalid tab storage */
    }
    const save = remember && !identity.admin
    const remembered = storeValue("sessionStorage", "sandbox.access", save ? token : null) === token
    function dispose() {
      disposed = true
      client.close()
      store.setState(sessionState().getState(), true)
    }
    return {
      client,
      identity,
      store,
      dispose,
      active: () => !disposed,
      remembered: !save || remembered,
      forget,
      signOut: () => {
        storeValue("sessionStorage", scope, null)
        storeValue("sessionStorage", "sandbox.access", null)
        storeValue("sessionStorage", "sandbox.last." + identity.credentialId, null)
        dispose()
      },
    }
  } catch (e) {
    client.close()
    throw e
  }
}

// The regular info refresh also probes the runner. A visible device needs only
// an authentication check between those refreshes. Session cleanup owns 401.
export function watchDevice({ identity, client, store, active }: Session) {
  if (identity.admin || !identity.features.includes("device-check")) return
  let current: AbortController | undefined
  let retryAt = 0
  async function check() {
    if (
      !active() ||
      current ||
      document.hidden ||
      !navigator.onLine ||
      store.getState().offline ||
      Date.now() < retryAt
    )
      return
    const request = new AbortController()
    current = request
    try {
      await client.checkAccess({ signal: request.signal })
    } catch (error) {
      if (!active() || request.signal.aborted) return
      if (
        error &&
        typeof error === "object" &&
        "retryAfterMs" in error &&
        typeof error.retryAfterMs === "number"
      )
        retryAt = Date.now() + error.retryAfterMs
      // Offline recovery revalidates the identity before allowing writes.
      if (
        !(
          error &&
          typeof error === "object" &&
          "status" in error &&
          Number(error.status) > 0 &&
          Number(error.status) < 500
        )
      )
        store.setState({ offline: true })
    } finally {
      if (current === request) current = undefined
    }
  }
  const visible = () => {
    if (document.hidden) {
      current?.abort()
      current = undefined
    } else void check()
  }
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) visible()
  }
  const timer = window.setInterval(check, 4000)
  document.addEventListener("visibilitychange", visible)
  window.addEventListener("pageshow", restored)
  return () => {
    clearInterval(timer)
    current?.abort()
    document.removeEventListener("visibilitychange", visible)
    window.removeEventListener("pageshow", restored)
  }
}
