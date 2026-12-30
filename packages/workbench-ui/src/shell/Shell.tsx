// SPDX-License-Identifier: AGPL-3.0-only

import type { Volume } from "@sandbox/sdk"
import {
  Activity as Keep,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Dialogs } from "../features/Dialogs.tsx"
import { Jobs } from "../features/Jobs.tsx"
import { Inspector, Workspace } from "../features/Workspace.tsx"
import {
  Context,
  Result,
  useData,
  useDialog,
  useInfo,
  useSession,
  useUI,
  useVolumes,
} from "../model/context.tsx"
import { storeValue, useLocale } from "../model/locale.tsx"
import { type Session, watchDevice } from "../model/session.ts"
import { Disconnected, isComposing, lazy, Modal, Panel, Status, Tool } from "../ui/Controls.tsx"
import { Brand, Icon } from "../ui/Icon.tsx"
import { type Page, parseRoute, tier, workspace } from "./routes.ts"

const Settings = lazy(() => import("../features/Settings.tsx"))
const Backups = lazy(() => import("../features/Backups.tsx"))
const Activity = lazy(() => import("../features/Activity.tsx"))
const pages: Page[] = ["workspaces", "jobs", "backups", "activity", "settings"]
function useViewport() {
  const measure = () => tier(window.innerWidth, window.innerHeight)
  const [size, set] = useState(measure)
  useLayoutEffect(() => {
    function sync() {
      set(measure())
    }
    sync()
    window.addEventListener("resize", sync)
    return () => {
      window.removeEventListener("resize", sync)
    }
  }, [])
  return size
}
export default function Shell({ session, logout }: { session: Session; logout: () => void }) {
  useEffect(() => watchDevice(session), [session])
  const value = useMemo(() => ({ ...session, logout }), [session, logout])
  return (
    <Context.Provider value={value}>
      <Navigation />
    </Context.Provider>
  )
}
function Navigation() {
  const { client, identity, store, remembered, active } = useSession()
  const { t, date } = useLocale()
  const size = useViewport()
  const last = "sandbox.last." + identity.credentialId
  const [route, set] = useState(() => parseRoute(location.hash))
  const [checking, setChecking] = useState<typeof route>()
  const [left, toggleLeft] = useState(true)
  const [right, toggleRight] = useState(true)
  const [overlay, setOverlay] = useState<"list" | "details" | "menu" | null>(null)
  const show = useCallback((next: "list" | "details" | "menu" | null) => {
    if (next && !history.state?.sandboxOverlay) history.pushState({ sandboxOverlay: next }, "")
    if (next === null && history.state?.sandboxOverlay) history.replaceState(null, "")
    setOverlay(next)
  }, [])
  const [width, resize] = useState(248)
  const offline = useUI((s) => s.offline)
  const confirmed = useUI((s) => s.confirmed)
  const count = useUI((s) => s.receipts.length)
  const open = useDialog()
  const dialog = useUI((s) => s.dialog)
  const [warning, dismiss] = useState(!remembered)
  const single = Boolean(identity.volumeId)
  const w = route.workspace
  const mobile = size === "mobile"
  const sheet = size === "sheet" || mobile
  const details = !!w && (size === "wide" ? right : overlay === "details")
  const list = !single && !sheet && left && (size === "wide" || !details)
  const query = useVolumes()
  const jobs = useData("jobs")
  const workspaceLink = useRef<HTMLAnchorElement>(null)
  useLayoutEffect(() => {
    if (dialog?.kind !== "search") return
    return () => {
      // Folding the sidebar can remove the shortcut's original focus target.
      if (document.activeElement === document.body) workspaceLink.current?.focus({ preventScroll: true })
    }
  }, [dialog])
  // A second client can create a workspace between two scheduled index reads.
  const resolveLink = useCallback(
    async (next: typeof route) => {
      const id = next.workspace
      if (!id || identity.volumeId) return
      setChecking(next)
      try {
        const rows = await client.volumes({ force: true })
        if (active() && parseRoute(location.hash).workspace === id && rows.some((row) => row.id === id))
          await client.jobs({ force: true })
      } catch {
        // Result exposes the shared projection error and a scoped retry.
      } finally {
        setChecking((current) => (current === next ? undefined : current))
      }
    },
    [active, client, identity.volumeId],
  )
  const [lastView, rememberView] = useState<Partial<Record<Page, string>>>({})
  useEffect(() => {
    const onPop = () => {
      setOverlay(history.state?.sandboxOverlay ?? null)
    }
    let lastHash: string | undefined
    const onRoute = () => {
      if (lastHash === location.hash) return
      lastHash = location.hash
      const next = parseRoute(location.hash)
      set(next)
      setOverlay(null)
      if (next.workspace) {
        const id = next.workspace
        // Known links stay local. Cold starts already have an index read in flight.
        const cached = !identity.volumeId && client.peek("volumes")
        if (cached && !cached.some((row) => row.id === id)) void resolveLink(next)
        store.setState((s) => ({ recent: [id, ...s.recent.filter((k) => k !== id)].slice(0, 24) }))
        storeValue("sessionStorage", last, location.hash)
      }
      if (!next.invalid) rememberView((old) => ({ ...old, [next.page]: location.hash }))
    }
    if (
      !location.hash ||
      location.hash === "#/" ||
      (location.hash === "#/workspaces" && identity.volumeId)
    ) {
      const saved = storeValue("sessionStorage", last)
      const dest = identity.volumeId
        ? workspace(identity.volumeId)
        : saved && parseRoute(saved).workspace
          ? saved
          : "#/workspaces"
      history.replaceState(null, "", dest)
    }
    onRoute()
    window.addEventListener("hashchange", onRoute)
    window.addEventListener("popstate", onPop)
    function keys(e: KeyboardEvent) {
      const search = e.ctrlKey !== e.metaKey && e.key.toLowerCase() === "k"
      const dismiss = !e.ctrlKey && !e.metaKey && e.key === "Escape"
      if (
        (!search && !dismiss) ||
        e.altKey ||
        e.shiftKey ||
        isComposing(e) ||
        e.defaultPrevented ||
        document.querySelector("dialog[open]") ||
        (e.target instanceof Element && e.target.closest(".xterm, .terminal textarea"))
      )
        return
      if (search) {
        e.preventDefault()
        store.setState({ dialog: { kind: "search" } })
      } else if (history.state?.sandboxOverlay) history.back()
    }
    function before(e: BeforeUnloadEvent) {
      const d = store.getState().draft
      if (d && d.original !== d.text) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    document.addEventListener("keydown", keys)
    window.addEventListener("beforeunload", before)
    return () => {
      window.removeEventListener("hashchange", onRoute)
      window.removeEventListener("popstate", onPop)
      document.removeEventListener("keydown", keys)
      window.removeEventListener("beforeunload", before)
    }
  }, [client, identity, last, resolveLink, store])
  useEffect(() => {
    const offline = () => store.setState({ offline: true })
    const online = async () => {
      try {
        await client.info({ force: true })
        if (active()) {
          for (const k of [
            "jobs",
            "volumes",
            "snapshots",
            "operations",
            "credentials",
            "usage",
          ] as const)
            client.invalidate(k)
          if (identity.volumeId) client.invalidate(["volume", identity.volumeId])
          const id = parseRoute(location.hash).workspace
          if (id) {
            client.invalidate(["volume", id])
            client.invalidate(["files", id])
          }
          store.setState({ offline: false, confirmed: Date.now() })
        }
      } catch {
        if (active()) offline()
      }
    }
    const visible = () => {
      client.setVisible(!document.hidden)
      if (!document.hidden && store.getState().offline) void online()
    }
    visible()
    document.addEventListener("visibilitychange", visible)
    window.addEventListener("online", online)
    window.addEventListener("offline", offline)
    const id = setInterval(() => {
      if (!document.hidden && store.getState().offline && navigator.onLine) void online()
    }, 4000)
    return () => {
      clearInterval(id)
      document.removeEventListener("visibilitychange", visible)
      window.removeEventListener("online", online)
      window.removeEventListener("offline", offline)
    }
  }, [client, store, active, identity.volumeId])
  const busy = jobs.data?.some((j) => j.state === "running" || j.state === "recovery")
  useEffect(() => {
    if (!busy) return
    const timer = setInterval(() => {
      if (!document.hidden) client.invalidate("jobs")
    }, 2000)
    return () => clearInterval(timer)
  }, [busy, client])
  const close = useCallback(() => {
    if (history.state?.sandboxOverlay) history.back()
    else setOverlay(null)
  }, [])
  const scoped = w && identity.volumeId && w !== identity.volumeId
  const volume = query.data?.find((v) => v.id === w)
  const target =
    route === checking || (!volume && query.error)
      ? { ...query, data: undefined, retry: single ? query.retry : () => resolveLink(route) }
      : query
  function link(page: Page) {
    const href =
      single && page === "workspaces"
        ? workspace(identity.volumeId ?? "")
        : (lastView[page] ?? "#/" + page)
    return (
      <a
        key={page}
        ref={page === "workspaces" ? workspaceLink : undefined}
        aria-current={page === route.page ? "page" : undefined}
        title={t(page)}
        href={page === route.page && (!single || page !== "workspaces") ? "#/" + page : href}
        onClick={() => {
          show(null)
          if (route.page === page && (!single || page !== "workspaces")) location.hash = "#/" + page
        }}
      >
        <Icon name={page} size={21} />
        <span>{t(page)}</span>
      </a>
    )
  }
  const sidebar = <WorkspaceList rows={query.data ?? []} current={w} close={() => show(null)} />
  const inspector = volume ? <Inspector key={volume.id} volume={volume} /> : null
  function tools() {
    return (
      <>
        {!single && !mobile && (
          <Tool
            label={t("showList")}
            icon="list"
            onClick={() => {
              if (sheet) show("list")
              else {
                show(null)
                toggleLeft(!list)
              }
            }}
          />
        )}
        {mobile && ((w && !single) || route.job) && (
          <Tool
            label={t("back")}
            icon="back"
            onClick={() => {
              location.hash = route.job ? "#/jobs" : "#/workspaces"
            }}
          />
        )}
      </>
    )
  }
  const home = route.page === "workspaces" && !w
  const allJobs = route.page === "jobs" && !route.job
  const [visited, mark] = useState({ home, allJobs })
  useEffect(() => {
    if ((home && !visited.home) || (allJobs && !visited.allJobs))
      mark({ home: home || visited.home, allJobs: allJobs || visited.allJobs })
  }, [visited, home, allJobs])
  const header = (title: string, actions?: ReactNode) => (
    <header className="stage-header">
      <div className="inline grow">
        {tools()}
        <h1>{title}</h1>
      </div>
      {actions}
    </header>
  )
  return (
    <Disconnected.Provider value={offline}>
      <div className="shell" data-size={size}>
        <nav className="rail" aria-label="Sandbox">
          {!mobile && <Brand />}
          {(mobile ? pages.slice(0, 3) : pages).map(link)}
          {mobile && (
            <button type="button" onClick={() => show("menu")}>
              <Icon name="menu" />
              {t("menu")}
            </button>
          )}
        </nav>
        {list && (
          <aside
            className="sidebar"
            style={{ width, maxWidth: details ? "calc(100vw - 784px)" : "calc(100vw - 510px)" }}
          >
            {sidebar}
            <input
              className="resize"
              type="range"
              min="216"
              max="340"
              value={width}
              aria-label={t("resize")}
              onChange={(e) => resize(+e.target.value)}
              onPointerDown={(e) => {
                e.preventDefault()
                e.currentTarget.setPointerCapture(e.pointerId)
              }}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId))
                  resize(
                    Math.max(
                      216,
                      Math.min(
                        340,
                        e.clientX - (e.currentTarget.parentElement?.getBoundingClientRect().left ?? 0),
                      ),
                    ),
                  )
              }}
            />
          </aside>
        )}
        <div className="stage">
          {offline && (
            <div role="alert" className="notice">
              {t("offline", { at: date(new Date(confirmed).toISOString()) })}
            </div>
          )}
          {warning && (
            <div className="notice">
              {t("noStorage")}
              <Tool label={t("dismiss")} icon="close" onClick={() => dismiss(false)} />
            </div>
          )}
          {count > 0 && (
            <a className="notice" href="#/activity">
              {t("unresolved", { count })} <Icon name="chev" />
            </a>
          )}
          <Panel scope={location.hash}>
            {(home || visited.home) && (
              <Keep mode={home && !route.invalid ? "visible" : "hidden"}>
                {header(
                  t("workspaces"),
                  !single && (
                    <button type="button" className="primary" onClick={() => open({ kind: "new" })}>
                      <Icon name="plus" />
                      {t("new")}
                    </button>
                  ),
                )}
                <Result query={query}>{(rows) => <Home rows={rows} />}</Result>
              </Keep>
            )}
            {(allJobs || visited.allJobs) && (
              <Keep mode={allJobs ? "visible" : "hidden"}>
                {header(
                  t("jobs"),
                  <button
                    type="button"
                    className="primary"
                    onClick={() =>
                      open({
                        kind: "run",
                        intent: identity.volumeId ? { volumeId: identity.volumeId } : {},
                      })
                    }
                  >
                    <Icon name="run" />
                    {t("run")}
                  </button>,
                )}
                <Jobs />
              </Keep>
            )}
            {route.invalid || scoped ? (
              <Unavailable />
            ) : w ? (
              <Result query={target}>
                {() =>
                  volume ? (
                    <Workspace
                      key={w}
                      volume={volume}
                      view={route.view ?? "files"}
                      tools={tools()}
                      toggle={
                        <Tool
                          icon="details"
                          label={t("details")}
                          onClick={() =>
                            size === "wide" ? toggleRight(!right) : show(details ? null : "details")
                          }
                        />
                      }
                    />
                  ) : (
                    <Unavailable />
                  )
                }
              </Result>
            ) : route.job ? (
              <>
                {header(
                  t("jobs"),
                  <button
                    type="button"
                    className="primary"
                    onClick={() =>
                      open({
                        kind: "run",
                        intent: identity.volumeId ? { volumeId: identity.volumeId } : {},
                      })
                    }
                  >
                    <Icon name="run" />
                    {t("run")}
                  </button>,
                )}
                <Jobs route={route} />
              </>
            ) : route.page === "backups" ? (
              <>
                {header(t("backups"))}
                <Backups />
              </>
            ) : route.page === "activity" ? (
              <>
                {header(t("activity"))}
                <Activity />
              </>
            ) : route.page === "settings" ? (
              <>
                {header(t("settings"))}
                <Settings />
              </>
            ) : null}
          </Panel>
        </div>
        {details && !sheet && inspector && (
          <aside className="inspector">
            <header className="row">
              <h2>{t("details")}</h2>
              <Tool
                label={t("close")}
                icon="close"
                onClick={() => (size === "wide" ? toggleRight(false) : show(null))}
              />
            </header>
            {inspector}
          </aside>
        )}
        {overlay && (sheet || overlay === "menu") && (
          <Modal title={t(overlay === "list" ? "workspaces" : overlay)} close={close}>
            {overlay === "list" ? (
              sidebar
            ) : overlay === "menu" ? (
              <nav className="stack sheet-menu" aria-label={t("menu")}>
                {link("activity")}
                {link("settings")}
              </nav>
            ) : (
              inspector
            )}
          </Modal>
        )}
        {dialog && (
          <Panel>
            <Dialogs dialog={dialog} />
          </Panel>
        )}
      </div>
    </Disconnected.Provider>
  )
}
function Unavailable() {
  const { t } = useLocale()
  return (
    <div className="center">
      <p>{t("not_found")}</p>
      <a href="#/workspaces">{t("workspaces")}</a>
    </div>
  )
}
function WorkspaceList({
  rows,
  current,
  close,
}: {
  rows: Volume[]
  current: string | undefined
  close: () => void
}) {
  const { t } = useLocale()
  const [filter, change] = useState("")
  const open = useDialog()
  const offline = useUI((s) => s.offline)
  const recent = useUI((s) => s.recent)
  const matches = filterRows(rows, filter, recent)
  return (
    <>
      <header className="row">
        <h2>{t("workspaces")}</h2>
        <Tool
          icon="plus"
          label={t("create")}
          onClick={() => {
            close()
            open({ kind: "new" })
          }}
        />
      </header>
      <div className="search">
        <Icon name="search" />
        <input
          type="search"
          placeholder={t("searchLabel")}
          aria-label={t("searchLabel")}
          value={filter}
          onChange={(e) => change(e.target.value)}
        />
      </div>
      <div className="scroll">
        <h3>{t("recent")}</h3>
        {matches.map((v) => (
          <a
            key={v.id}
            className="workspace-row"
            title={v.name}
            aria-current={v.id === current ? "page" : undefined}
            href={workspace(v.id, v.state === "busy" ? "runs" : "files")}
            onClick={close}
          >
            <Icon name="files" />
            <span className="grow ellipsis">{v.name}</span>
            <Status value={v.state} />
          </a>
        ))}
        {matches.length === 0 &&
          (filter ? (
            <button type="button" onClick={() => change("")}>
              {t("clear")}
            </button>
          ) : (
            <p>{t("empty")}</p>
          ))}
      </div>
      <a className="connection" href="#/settings">
        {!offline && <span className="dot" />}
        <span className="ellipsis">{location.host}</span>
        <small>{t(offline ? "disconnected" : "connected")}</small>
      </a>
    </>
  )
}
function filterRows(rows: Volume[], filter: string, recent: string[]) {
  const term = filter.trim().toLowerCase()
  const rank = (v: Volume) =>
    recent.includes(v.id) ? recent.indexOf(v.id) : v.state === "busy" ? 99 : 100
  return rows
    .filter((v) => (v.name + " " + v.id).toLowerCase().includes(term))
    .sort((a, b) => rank(a) - rank(b))
}
function Home({ rows }: { rows: Volume[] }) {
  const { t, date } = useLocale()
  const open = useDialog()
  const info = useInfo()
  const recent = useUI((s) => s.recent)
  const [filter, change] = useState("")
  const matches = filterRows(rows, filter, recent)
  if (!rows.length)
    return (
      <div className="center">
        <div className="sprout">
          <Brand />
        </div>
        <h1>{t("welcome")}</h1>
        <p>{t("welcomeText")}</p>
        <div className="inline">
          {!info.volumeId && (
            <>
              <button
                type="button"
                className="primary"
                disabled={!info.runnerReady}
                onClick={() => open({ kind: "sample" })}
              >
                <Icon name="run" />
                {t("sample")}
              </button>
              <button type="button" onClick={() => open({ kind: "new" })}>
                {t("create")}
              </button>
              <button type="button" onClick={() => open({ kind: "import" })}>
                {t("import")}
              </button>
            </>
          )}
        </div>
        {!info.runnerReady && <p className="warning">{t("runner_unavailable")}</p>}
      </div>
    )
  return (
    <div className="content stack">
      <div className="row">
        <input
          type="search"
          aria-label={t("searchLabel")}
          placeholder={t("searchLabel")}
          value={filter}
          onChange={(e) => change(e.target.value)}
        />
        {!info.volumeId && (
          <button type="button" onClick={() => open({ kind: "import" })}>
            {t("import")}
          </button>
        )}
      </div>
      {matches.map((v) => (
        <a className="item" href={workspace(v.id, v.state === "busy" ? "runs" : "files")} key={v.id}>
          <span className="tile">
            <Icon name="files" />
          </span>
          <span className="grow">
            <strong>{v.name}</strong>
            <small>{date(v.createdAt)}</small>
          </span>
          <Status value={v.state} />
          <Icon name="chev" />
        </a>
      ))}
      {!matches.length && (
        <button type="button" onClick={() => change("")}>
          {t("clear")}
        </button>
      )}
    </div>
  )
}
