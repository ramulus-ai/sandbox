// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useState } from "react"
import { describe, useLocale } from "../../model/locale.tsx"
export function useRead<T>(load: (signal: AbortSignal) => Promise<T>, keys: string) {
  const [result, update] = useState<{ key: string; data?: T; error?: unknown }>()
  const refetch = useCallback(
    (ac: AbortController) => {
      void load(ac.signal).then(
        (data) => {
          if (!ac.signal.aborted) update({ key: keys, data })
        },
        (error) => {
          if (!ac.signal.aborted) update({ key: keys, error })
        },
      )
    },
    [load, keys],
  )
  useEffect(() => {
    const ac = new AbortController()
    refetch(ac)
    return () => ac.abort()
  }, [refetch])
  return result?.key === keys ? result : undefined
}
export function LoadError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useLocale()
  return (
    <div className="notice">
      <span>{describe(error, t)}</span>
      <button type="button" onClick={retry}>
        {t("retry")}
      </button>
    </div>
  )
}
