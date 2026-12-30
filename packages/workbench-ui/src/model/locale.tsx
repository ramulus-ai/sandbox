// SPDX-License-Identifier: AGPL-3.0-only

import type { Key, Locale, Preference, Translate } from "@sandbox/i18n"
import { createContext, useContext } from "react"
export type Theme = "system" | "dark" | "light"
export type Preferences = Locale & {
  theme: Theme
  chooseTheme: (v: Theme) => void
  chooseLanguage: (v: Preference) => void
}
export const LocaleContext = createContext<Preferences | null>(null)
export function useLocale() {
  const value = useContext(LocaleContext)
  if (!value) throw Error("missing locale")
  return value
}
const codes = new Set([
  "busy",
  "unauthorized",
  "not_found",
  "forbidden",
  "invalid_request",
  "precondition_failed",
  "revision_mismatch",
  "unknown_outcome",
  "key_conflict",
  "reauthentication_required",
  "scheduler_unavailable",
  "budget_exceeded",
  "pty_busy",
  "preview_busy",
  "port_not_allowed",
  "port_denied",
  "runner_unavailable",
  "offlineTarget",
  "reader_unavailable",
  "sizeLimit",
  "invalidCommand",
  "state_unavailable",
  "backup_offline",
  "checkpoint_busy",
  "volume_busy",
  "pairFail",
  "pairing_expired",
  "pairUnavailable",
  "pairLimit",
  "chunkError",
  "vault_unavailable",
  "checksumMismatch",
  "verifyPending",
  "scopeChanged",
])
export function describe(error: unknown, t: Translate) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : ""
  if (code === "unsupported") return t("unsupportedServer")
  const lost = error && typeof error === "object" && "key" in error
  return t(codes.has(code) ? (code as Key) : lost ? "unknown_outcome" : "error")
}
export function storeValue(area: "localStorage" | "sessionStorage", key: string, value?: string | null) {
  try {
    const storage = window[area]
    if (value === null) storage.removeItem(key)
    else if (value !== undefined) storage.setItem(key, value)
    return storage.getItem(key)
  } catch {
    return null
  }
}
export function download(blob: Blob, name: string) {
  const a = document.createElement("a")
  const url = URL.createObjectURL(blob)
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
