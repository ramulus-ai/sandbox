// SPDX-License-Identifier: AGPL-3.0-only

import type { Operation, Receipt } from "@sandbox/sdk"
import { useEffect, useState } from "react"
import { Result, useData, useSession, useUI } from "../model/context.tsx"
import { useLocale } from "../model/locale.tsx"
import { jobLink } from "../shell/routes.ts"
import { Copy, Status, useAction } from "../ui/Controls.tsx"

function Entry({ value: o }: { value: Operation }) {
  const { t, date } = useLocale()
  return (
    <div className="item">
      <div className="grow">
        <strong>{o.action}</strong>
        <small>
          {date(o.createdAt)} · {o.id}
        </small>
        {o.resourceId && o.action.startsWith("job.") ? (
          <a href={jobLink(o.resourceId)}>{o.resourceId}</a>
        ) : (
          <code>{o.resourceId}</code>
        )}
        {o.action === "credential.issue" && <a href="#/settings">{t("pendingAccess")}</a>}
      </div>
      <Status value={o.state} />
      <Copy text={o.id} />
    </div>
  )
}
function Pending({ receipt: r }: { receipt: Receipt }) {
  const { client, forget } = useSession()
  const { t } = useLocale()
  const { act, pending, message } = useAction()
  const [op, set] = useState<Operation>()
  return (
    <div className="notice">
      <span>
        {r.kind} · {r.id ?? t("unknown")}
      </span>
      {op && <Entry value={op} />}
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          void act(async () => {
            const o = await client.recover(r)
            if (o) {
              set(o)
              if (["failed", "succeeded", "interrupted"].includes(o.state)) {
                client.invalidate("operations")
                forget(r.key)
              }
            } else throw { code: "unknown_outcome" }
          })
        }
      >
        {t(pending ? "syncing" : "review")}
      </button>
      {message}
    </div>
  )
}
export default function Activity() {
  const { t } = useLocale()
  const { client, store } = useSession()
  const receipts = useUI((s) => s.receipts)
  const query = useData("operations")
  const [filter, change] = useState(store.getState().selectedOp ?? "")
  const [id, set] = useState(store.getState().selectedOp ?? "")
  const single = useData(["operation", id], !!id)
  useEffect(() => {
    if (!query.data?.some((v) => v.state === "running")) return
    const timer = setInterval(() => {
      if (!document.hidden) client.invalidate("operations")
    }, 2000)
    return () => clearInterval(timer)
  }, [client, query.data])
  return (
    <div className="content stack">
      {receipts.map((r) => (
        <Pending key={r.key} receipt={r} />
      ))}
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          store.setState({ selectedOp: filter.trim() })
          set(filter.trim())
        }}
      >
        <input
          type="search"
          value={filter}
          placeholder={t("operationId")}
          aria-label={t("search")}
          onChange={(e) => {
            change(e.target.value)
            store.setState({ selectedOp: "" })
            set("")
          }}
        />
        <button type="submit" disabled={!filter.trim()}>
          {t("review")}
        </button>
      </form>
      {id && <Result query={single}>{(o) => <Entry value={o} />}</Result>}
      <h3>{t("recent100")}</h3>
      <Result query={query}>
        {(rows) => {
          const matches = rows.filter((o) =>
            [o.id, o.resourceId, o.action, o.state].join(" ").includes(filter),
          )
          return matches.length ? (
            matches.map((o) => <Entry key={o.id} value={o} />)
          ) : (
            <p>{t("empty")}</p>
          )
        }}
      </Result>
    </div>
  )
}
