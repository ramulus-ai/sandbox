// SPDX-License-Identifier: AGPL-3.0-only

import type { Credential, FileEntry, Info, Job, Operation, Snapshot, Usage, Volume } from "@sandbox/sdk"
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react"
import { useStore } from "zustand"
import { Loading } from "../ui/Controls.tsx"
import { describe, useLocale } from "./locale.tsx"
import type { Dialog, Session, State } from "./session.ts"
export const Context = createContext<(Session & { logout: () => void }) | null>(null)
export function useSession() {
  const s = useContext(Context)
  if (!s) throw Error("missing session")
  return s
}
export function useUI<T>(select: (state: State) => T) {
  return useStore(useSession().store, select)
}
export function useDialog() {
  const { store } = useSession()
  return (dialog?: Dialog) => store.setState({ dialog })
}
type Index = {
  info: Info
  volumes: Volume[]
  snapshots: Snapshot[]
  jobs: Job[]
  credentials: Credential[]
  usage: Usage
  operations: Operation[]
  volume: Volume
  files: FileEntry[]
  job: Job
  operation: Operation
}
type Single = "volume" | "files" | "job" | "operation"
type Key = Exclude<keyof Index, Single> | readonly [Single, string]
type Data<K extends Key> = K extends readonly [infer T extends Single, string]
  ? Index[T]
  : K extends keyof Index
    ? Index[K]
    : never
export function useData<const K extends Key>(input: K, enabled = true) {
  const { client, store } = useSession()
  const kind = typeof input === "string" ? input : input[0]
  const id = typeof input === "string" ? undefined : input[1]
  const key = useMemo(() => (id === undefined ? kind : [kind, id]) as K, [id, kind])
  const snapshot = useSyncExternalStore(
    useCallback((cb) => (enabled ? client.subscribe(key, cb) : () => {}), [client, key, enabled]),
    () => (enabled ? client.inspect(key) : undefined),
  )
  const read = useCallback(
    async (force: boolean, signal?: AbortSignal) => {
      if (!enabled) return
      try {
        await client.read(key, { force, ...(signal ? { signal } : {}) })
      } catch {
        /* inspect exposes the shared result, including background errors */
      }
    },
    [client, key, enabled],
  )
  useEffect(() => {
    const ac = new AbortController()
    void read(false, ac.signal)
    return () => ac.abort()
  }, [read])
  const error = snapshot?.error
  const at = snapshot?.updatedAt
  useEffect(() => {
    if (
      error &&
      (!(typeof error === "object" && "status" in error) ||
        error.status === 0 ||
        Number(error.status) >= 500)
    )
      store.setState({ offline: true })
    else if (at && at > store.getState().confirmed && navigator.onLine)
      store.setState({ confirmed: at, offline: false })
  }, [store, at, error])
  return {
    data: snapshot?.data as Data<K> | undefined,
    updatedAt: at,
    stale: snapshot?.stale ?? true,
    error,
    retry: () => read(true),
  }
}
export function Result<T>({
  query,
  children,
}: {
  query: { data: T | undefined; error: unknown; retry: () => void }
  children: (v: T) => ReactNode
}) {
  const { t } = useLocale()
  if (query.error && query.data === undefined)
    return (
      <div className="notice">
        <p role="alert">{describe(query.error, t)}</p>
        <button type="button" onClick={query.retry}>
          {t("retry")}
        </button>
      </div>
    )
  return query.data === undefined ? <Loading /> : <>{children(query.data)}</>
}
export function useInfo() {
  const { identity } = useSession()
  return useData("info").data ?? identity
}
export function useVolumes() {
  const { identity } = useSession()
  const many = useData("volumes", !identity.volumeId)
  const single = useData(["volume", identity.volumeId ?? ""], Boolean(identity.volumeId))
  return identity.volumeId ? { ...single, data: single.data ? [single.data] : undefined } : many
}
