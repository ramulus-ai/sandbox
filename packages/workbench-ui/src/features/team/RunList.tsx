// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectProjection, RunView, SandboxClient } from "@sandbox/sdk"
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react"
import { useLocale } from "../../model/locale.tsx"
import { Loading, Status, statusKey } from "../../ui/Controls.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { LoadError } from "./Read.tsx"
import { QueueReason, RunTimes } from "./RunTimes.tsx"
import { Recovery } from "./Transfers.tsx"

type Props = {
  data: ProjectProjection
  client: SandboxClient
  focusedRun: RunView | undefined
  observed: (run: RunView) => void
  allowed: boolean
  disabled: boolean
  cancel: (run: RunView) => Promise<void>
}

// Follow the last action in this project without announcing every historical
// row or every unrelated update from the project event stream.
export function RunAnnouncement({ run }: { run: RunView | undefined }) {
  const { t } = useLocale()
  const [visible, show] = useState(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => show(true))
    return () => cancelAnimationFrame(frame)
  }, [])
  return (
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {visible && run && (
        <>
          {t("runs")} {run.runId.slice(-8)} {t(statusKey(run.state))}
          {run.cleanup && ` · ${t("cleanup")}`}
        </>
      )}
    </span>
  )
}
export function RunList({ data, client, allowed, disabled, cancel, focusedRun, observed }: Props) {
  const { t } = useLocale()
  const label = useId()
  const [trail, move] = useState<string[]>([])
  const cursor = trail.at(-1)
  const current = useRef<HTMLSpanElement>(null)
  const read = useSyncExternalStore(
    useCallback(
      (cb) => (cursor ? client.subscribe(["runPage", cursor], cb) : () => {}),
      [client, cursor],
    ),
    () => (cursor ? client.inspect(["runPage", cursor]) : undefined),
  )
  const retry = useCallback(
    (signal?: AbortSignal) => {
      if (cursor)
        void client
          .read(["runPage", cursor], { force: true, ...(signal ? { signal } : {}) })
          .catch(() => {})
    },
    [client, cursor],
  )
  useEffect(() => {
    const ac = new AbortController()
    retry(ac.signal)
    return () => ac.abort()
  }, [retry])
  const page = read?.data
  const next = cursor ? page?.nextCursor : data.nextRunCursor
  const runs = cursor ? page?.items : data.runs
  useEffect(() => {
    if (!focusedRun) return
    const current = data.runs.find((r) => r.runId === focusedRun.runId)
    const historical = !read?.stale && page?.items.find((r) => r.runId === focusedRun.runId)
    for (const row of [current, historical]) {
      if (row && BigInt(row.revision) > BigInt(focusedRun.revision)) observed(row)
    }
  }, [focusedRun, observed, data.runs, read?.stale, page])
  const navigate = (pages: string[]) => {
    current.current?.focus()
    move(pages)
  }
  return (
    <>
      {(cursor || next) && (
        <nav className="row run-pages" aria-label={t("runHistory")}>
          <button type="button" disabled={!cursor} onClick={() => navigate(trail.slice(0, -1))}>
            {t("previousPage")}
          </button>
          <span aria-live="polite" ref={current} tabIndex={-1}>
            {t("ledgerPage", { page: trail.length + 1 })}
          </span>
          <button
            type="button"
            disabled={!next || trail.includes(next)}
            onClick={() => {
              if (next) navigate([...trail, next])
            }}
          >
            {t("nextPage")}
          </button>
        </nav>
      )}
      {read?.error ? (
        <LoadError error={read.error} retry={() => retry()} />
      ) : !runs ? (
        <Loading />
      ) : (
        <>
          {runs.map((j) => (
            <div key={j.runId} className="item run-row">
              <span className="grow">
                <code id={label + j.runId} title={j.runId}>
                  {j.runId}
                </code>
                <QueueReason run={j} />
                {j.nodeId && <small>{j.nodeId}</small>}
                {j.state !== "queued" && j.state !== "assigned" && j.state !== "running" && (
                  <small>{j.cleanup ? t("cleanup") : t("cleanupPending")}</small>
                )}
              </span>
              <RunTimes run={j} />
              <Status value={j.state} />
              {j.state === "recovery" && <Recovery run={j} />}
              {allowed &&
                j.canCancel !== false &&
                ["running", "assigned", "queued"].includes(j.state) && (
                  <button
                    type="button"
                    aria-describedby={label + j.runId}
                    disabled={disabled || read?.stale}
                    onClick={() => {
                      void cancel(j).finally(() => {
                        if (cursor) retry()
                      })
                    }}
                  >
                    {t("cancelJob")}
                  </button>
                )}
            </div>
          ))}
          {runs.length === 0 && (
            <div className="center">
              <div className="sprout">
                <Icon name="jobs" size={38} />
              </div>
              <p>{t("empty")}</p>
            </div>
          )}
        </>
      )}
    </>
  )
}
