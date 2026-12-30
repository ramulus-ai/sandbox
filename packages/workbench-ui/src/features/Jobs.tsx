// SPDX-License-Identifier: AGPL-3.0-only

import { type Job, jobState } from "@sandbox/sdk"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Result, useData, useDialog, useInfo, useSession, useUI } from "../model/context.tsx"
import { download, useLocale } from "../model/locale.tsx"
import { jobLink, type Route, workspace } from "../shell/routes.ts"
import { Disclosure, lazy, Modal, Panel, Status, useAction } from "../ui/Controls.tsx"
import { Icon } from "../ui/Icon.tsx"

const Terminal = lazy(() => import("./terminal/Terminal.tsx"))
const Preview = lazy(() => import("./terminal/Preview.tsx"))
export function Jobs({ route, volumeId }: { route?: Route; volumeId?: string }) {
  const query = useData("jobs")
  const { t, date } = useLocale()
  const [search, set] = useState("")
  const { identity } = useSession()
  const open = useDialog()
  if (route?.job) return <Report id={route.job} key={route.job} />
  return (
    <div className="content stack">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          if (search.trim()) location.hash = jobLink(search.trim())
        }}
      >
        <input
          type="search"
          aria-label={t("jobId")}
          value={search}
          placeholder={t("jobId")}
          onChange={(e) => set(e.target.value)}
        />
        <button type="submit" disabled={!search.trim()}>
          {t("open")}
        </button>
      </form>
      <h3>{t("recent100")}</h3>
      <Result query={query}>
        {(rows) => {
          const jobs = rows.filter((j) => !volumeId || j.volumeId === volumeId)
          return jobs.length ? (
            jobs.map((j) => (
              <a className="item" key={j.id} href={jobLink(j.id)}>
                <span className="tile">
                  <Icon name="jobs" />
                </span>
                <span className="grow">
                  <strong>{date(j.createdAt)}</strong>
                  <small>{j.id}</small>
                  <small>{j.volumeId || t("temporary")}</small>
                </span>
                <Status value={j.state} />
                <Icon name="chev" />
              </a>
            ))
          ) : (
            <div className="center">
              <p>{t("empty")}</p>
              <button
                type="button"
                onClick={() =>
                  open({
                    kind: "run",
                    intent: { volumeId: volumeId || identity.volumeId || undefined, sample: true },
                  })
                }
              >
                {t("sample")}
              </button>
            </div>
          )
        }}
      </Result>
    </div>
  )
}
function Report({ id }: { id: string }) {
  const query = useData(["job", id])
  const { client } = useSession()
  const job = query.data
  useEffect(() => {
    if (!job || job.cleanup || !["running", "recovery"].includes(job.state)) return
    const tick = () => {
      if (!document.hidden) void client.job(id, { force: true }).catch(() => {})
    }
    const timer = setInterval(tick, 1000)
    document.addEventListener("visibilitychange", tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [job, id, client])
  useEffect(() => {
    if (!job?.cleanup) return
    client.invalidate("jobs")
    if (job.volumeId) {
      client.invalidate("volumes")
      client.invalidate(["volume", job.volumeId])
      client.invalidate(["files", job.volumeId])
    }
  }, [job?.cleanup, job?.volumeId, client])
  return <Result query={query}>{(job) => <ReportBody job={job} stale={query.stale} />}</Result>
}
function ReportStatus({ state, cleanup, stale }: Pick<Job, "state" | "cleanup"> & { stale: boolean }) {
  const { t } = useLocale()
  const parsed = jobState.safeParse(state)
  const status = parsed.success ? parsed.data : "unknown"
  const [last, announce] = useState<{ status: string; cleanup: boolean; text: string }>()
  useEffect(() => {
    if (stale || (last?.status === status && last.cleanup === cleanup)) return
    const parts = [t("report"), t(status)]
    if (cleanup || status !== "running") parts.push(t(cleanup ? "cleanup" : "cleanupPending"))
    // Give assistive technology an empty region first, even on a cached report.
    // Only commit the latest confirmed pair after Strict Mode or a rapid refresh.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => announce({ status, cleanup, text: parts.join(" — ") }))
    })
    return () => cancelAnimationFrame(frame)
  }, [status, cleanup, stale, last, t])
  return (
    <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
      {last?.text}
    </span>
  )
}
function ReportBody({ job: j, stale }: { job: Job; stale: boolean }) {
  const { t, date } = useLocale()
  const { client, store } = useSession()
  const info = useInfo()
  const open = useDialog()
  const again = useUI((s) => s.history.get(j.id))
  const [canceling, cancel] = useState(false)
  const [requested, request] = useState(false)
  const [show, set] = useState(false)
  const running = j.state === "running"
  const { act, pending, message, disabled } = useAction()
  const owns = !!(info.admin || (info.volumeId === j.volumeId && info.volumeId) || again)
  return (
    <div className="content stack">
      <ReportStatus state={j.state} cleanup={j.cleanup} stale={stale} />
      <div className="row">
        <a href="#/jobs">← {t("jobs")}</a>
        <Status value={j.state} />
      </div>
      <div className="card stack">
        <div className="row">
          <strong>{date(j.createdAt)}</strong>
          {j.volumeId ? (
            <a href={workspace(j.volumeId)}>{t("seeFiles")}</a>
          ) : (
            <span>{t("temporary")}</span>
          )}
        </div>
        <code>{j.id}</code>
        {!running && (
          <div className="inline">
            {j.exitCode >= 0 && (
              <strong>
                {t("exit")} {j.exitCode}
              </strong>
            )}
            <span className={j.cleanup ? "" : "warning"}>
              {t(j.cleanup ? "cleanup" : "cleanupPending")}
            </span>
          </div>
        )}
        <div className="inline">
          {running ? (
            <button type="button" className="danger" disabled={requested} onClick={() => cancel(true)}>
              {t(requested ? "canceling" : "cancelJob")}
            </button>
          ) : (
            <button
              type="button"
              onClick={() =>
                open({
                  kind: "run",
                  intent: {
                    ...(j.volumeId ? { volumeId: j.volumeId } : {}),
                    ...(again ? { again } : {}),
                  },
                })
              }
              disabled={!j.cleanup}
            >
              {t(again ? "again" : "newRun")}
            </button>
          )}
          {owns &&
            (info.features.includes("terminal") || info.features.includes("pty")) &&
            (running || show) && (
              <button type="button" aria-pressed={show} onClick={() => set(!show)}>
                {t("terminal")}
              </button>
            )}
          {running && owns && info.features.includes("preview") && (
            <Panel>
              <Preview id={j.id} ports={info.previewPorts ?? []} key={info.previewPorts?.join()} />
            </Panel>
          )}
        </div>
      </div>
      {show && (
        <Panel>
          <Terminal job={j} />
        </Panel>
      )}
      <div className="row">
        <h2>{t("stdout")}</h2>
        <button type="button" onClick={() => download(new Blob([j.stdout]), "stdout.txt")}>
          <Icon name="download" />
          {t("download")}
        </button>
      </div>
      <Log text={j.stdout} waiting={running} />
      <h2>{t("stderr")}</h2>
      <Log text={j.stderr} waiting={running} />
      {j.truncated && <p className="warning">{t("truncated")}</p>}
      {j.error === "input_unavailable" ? (
        <p role="alert">{t("inputFailed")}</p>
      ) : (
        j.error && <code>{j.error}</code>
      )}
      <Disclosure label={t("environment")}>
        <p>
          {j.cpus} CPU · {j.memoryMB} MiB · {j.timeoutSeconds} s · {j.network}
        </p>
        <code>{j.image}</code>
      </Disclosure>
      {(info.admin || again) && (
        <button
          type="button"
          className="plain"
          onClick={() => {
            store.setState({ selectedOp: j.operationId })
            location.hash = "#/activity"
          }}
        >
          {t("seeOperation")} · {j.operationId}
        </button>
      )}
      {canceling && (
        <Modal title={t("cancelJob")} locked={pending} close={() => cancel(false)}>
          <code>{j.id}</code>
          {message}
          <button
            type="button"
            disabled={disabled || !running}
            className="danger"
            onClick={() =>
              void act(async () => {
                await client.cancel(j.id)
                request(true)
                cancel(false)
              })
            }
          >
            {t("confirm")}
          </button>
        </Modal>
      )}
    </div>
  )
}
export function Log({ text, waiting }: { text: string; waiting: boolean }) {
  const { t } = useLocale()
  const ref = useRef<HTMLPreElement>(null)
  const [follow, set] = useState(true)
  // A rotation, a keyboard or a receipt can change the available height
  // without appending any bytes. Keep a reader at the tail only if they
  // were already following it. A scroll event can precede resize delivery.
  const size = useRef({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !follow) return
    const pin = () => {
      if (!el.clientHeight) return
      size.current = { width: el.clientWidth, height: el.clientHeight }
      el.scrollTop = el.scrollHeight
    }
    pin()
    const observer = new ResizeObserver(pin)
    observer.observe(el)
    return () => observer.disconnect()
  }, [follow])
  useLayoutEffect(() => {
    const el = ref.current
    if (el && follow) el.scrollTop = el.scrollHeight
  }, [text, follow])
  return (
    <>
      <pre
        className="log"
        ref={ref}
        onScroll={(e) => {
          const el = e.currentTarget
          if (
            follow &&
            (size.current.height !== el.clientHeight || size.current.width !== el.clientWidth)
          )
            return
          set(el.scrollHeight - el.clientHeight - el.scrollTop <= 8)
        }}
      >
        {text || t(waiting ? "wait" : "noOutput")}
      </pre>
      {!follow && (
        <button type="button" onClick={() => set(true)}>
          {t("seeLatest")}
        </button>
      )}
    </>
  )
}
