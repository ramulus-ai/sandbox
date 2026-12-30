// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useState } from "react"
import { z } from "zod/mini"
import { storeValue, useLocale } from "../../model/locale.tsx"
import { Status } from "../../ui/Controls.tsx"
import type { TeamRequest } from "./api.ts"

const text = z.string()
const receipt = z.object({ id: text, resourceId: text, action: text, state: text, createdAt: text })
const pending = z.array(text.check(z.regex(/^[a-zA-Z0-9_.:-]{8,128}$/)))
function read(scope: string) {
  try {
    return pending.parse(JSON.parse(storeValue("sessionStorage", scope) ?? "[]"))
  } catch {
    return []
  }
}
export function useReceipts(identity: string, project: string) {
  const scope = "sandbox.review." + JSON.stringify([identity, project])
  const [keys, set] = useState(() => read(scope))
  const track = useCallback(
    (key: string, add: boolean) => {
      const saved = read(scope)
      const update = (keys: string[]) =>
        add ? [...new Set([...keys, key])] : keys.filter((k) => k !== key)
      storeValue("sessionStorage", scope, JSON.stringify(update(saved)))
      set(update)
    },
    [scope],
  )
  return { keys, track }
}
export function Review({
  requestKey,
  api,
  close,
}: {
  requestKey: string
  api: TeamRequest
  close: () => void
}) {
  const { t, date } = useLocale()
  const [result, set] = useState<z.infer<typeof receipt>>()
  const [ready, show] = useState(false)
  const [busy, lock] = useState(false)
  const [unknown, fail] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => show(true), 1200)
    return () => clearTimeout(timer)
  }, [])
  if (!ready) return null
  return (
    <div className="notice">
      <div className="grow">
        <strong>{t(result ? "receiptId" : "unknown_outcome")}</strong>
        {result ? (
          <>
            <p>
              {result.action} · {date(result.createdAt)}
            </p>
            <Status value={result.state} />
            <code>
              {result.id} · {result.resourceId}
            </code>
            {result.action.startsWith("account.") && <p>{t("replayUnavailable")}</p>}
          </>
        ) : (
          <code>{requestKey}</code>
        )}
        {unknown && <p role="status">{t("verifyPending")}</p>}
      </div>
      {result ? (
        <button type="button" onClick={close}>
          {t("close")}
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            lock(true)
            fail(false)
            try {
              set(await api("operations/by-key/" + encodeURIComponent(requestKey), receipt))
            } catch {
              fail(true)
            } finally {
              lock(false)
            }
          }}
        >
          {t("reviewReceipt")}
        </button>
      )}
    </div>
  )
}
