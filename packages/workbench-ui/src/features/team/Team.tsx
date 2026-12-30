// SPDX-License-Identifier: AGPL-3.0-only

import {
  type NodeView,
  type ProjectStatus,
  parseCommand,
  type RunView,
  SandboxClient,
} from "@sandbox/sdk"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { z } from "zod/mini"
import { download, storeValue, useLocale } from "../../model/locale.tsx"
import type { Platform } from "../../model/session.ts"
import {
  Choice,
  Copy,
  Disconnected,
  isComposing,
  Loading,
  Modal,
  Segments,
  Status,
  Toggle,
  useAction,
} from "../../ui/Controls.tsx"
import { Brand, Icon } from "../../ui/Icon.tsx"
import { Preferences } from "../Login.tsx"
import {
  type Account,
  type Auth,
  account,
  audit,
  type Member,
  member,
  type Project,
  page,
  policy,
  sessionSchema,
  type TeamRequest,
  teamClient,
  token,
} from "./api.ts"
import { Costs } from "./Costs.tsx"
import { NodeDrain } from "./NodeDrain.tsx"
import { LoadError, useRead } from "./Read.tsx"
import { Reader } from "./Reader.tsx"
import { Review, useReceipts } from "./Review.tsx"
import { RunAnnouncement, RunList } from "./RunList.tsx"
import { bindSession, sessionDeadline, useDirectory, useExpired } from "./scope.ts"
import { Transfers } from "./Transfers.tsx"

const scopes = {
  runs: "runs:read",
  workspaces: "volumes:read",
  nodes: "nodes:read",
  usage: "usage:read",
  transfer: "backups:export",
  members: "members:manage",
  accounts: "accounts:manage",
  audit: "audit:read",
  policies: "policies:manage",
  settings: "",
}
type Tab = keyof typeof scopes
const tabs = Object.keys(scopes) as Tab[]
const roles = ["viewer", "developer", "data-admin", "project-admin", "auditor"] as const
const permissions = ["runs:read", "runs:submit", "runs:cancel", "events:read", "usage:read"]
const more = (cursor?: string) => (cursor ? `?cursor=${encodeURIComponent(cursor)}` : "")
export default function Team({ platform }: { platform: Platform }) {
  const { t } = useLocale()
  const [generation, reset] = useState(0)
  const clear = useCallback(() => reset((g) => (g === generation ? g + 1 : g)), [generation])
  const anonymous = useMemo(() => teamClient(platform, undefined, clear), [platform, clear])
  const auth = useRead(
    useCallback(
      async (signal) => {
        const requested = Date.now()
        const auth = await anonymous("/auth/session", sessionSchema, { signal })
        return { ...auth, deadline: auth.authenticated ? sessionDeadline(auth, requested) : undefined }
      },
      [anonymous],
    ),
    String(generation),
  )
  const expired = useExpired(auth?.data?.deadline)
  if (!auth) return <Loading />
  if (!auth.data) return <LoadError error={auth.error} retry={clear} />
  if (!auth.data.authenticated || expired)
    return (
      <div className="login">
        <div className="login-body">
          <section className="connect-card stack">
            <div className="sprout">
              <Brand />
            </div>
            <h1>Ramulus Sandbox</h1>
            {expired && (
              <div className="notice" role="alert">
                {t("unauthorized")}
                <button type="button" onClick={clear}>
                  {t("retry")}
                </button>
              </div>
            )}
            {auth.data.providers.length ? (
              auth.data.providers.map((p) => (
                <a key={p.type} className="button primary" href="/auth/oidc/start">
                  {t("organization", { name: p.name })}
                </a>
              ))
            ) : (
              <p>{t("noProvider")}</p>
            )}
            <Preferences />
            <a href="/source.tar.gz">{t("source")}</a>
          </section>
        </div>
      </div>
    )
  return <TeamSession key={generation} auth={auth.data} platform={platform} clear={clear} />
}

type SessionProps = { auth: Auth; platform: Platform; clear: () => void }
function TeamSession({ auth, platform, clear }: SessionProps) {
  const scoped = useMemo(
    () => bindSession(platform, auth.credentialId ?? ""),
    [platform, auth.credentialId],
  )
  const api = useMemo(() => teamClient(scoped, auth, clear), [auth, scoped, clear])
  const directory = useDirectory(api)
  return (
    <Disconnected.Provider value={directory.view.stale}>
      <Projects auth={auth} platform={scoped} clear={clear} api={api} directory={directory} />
    </Disconnected.Provider>
  )
}

function Projects({
  auth,
  platform,
  clear,
  api,
  directory: { view, load },
}: SessionProps & {
  api: TeamRequest
  directory: ReturnType<typeof useDirectory>
}) {
  const { t, date } = useLocale()
  const recent = `sandbox.team.project.${auth.credentialId}`
  const [target, select] = useState(() => storeValue("sessionStorage", recent) ?? "")
  const [create, show] = useState(false)
  const [switcher, showProjects] = useState(false)
  const [org, set] = useState("")
  const [name, rename] = useState("")
  const [delivery, showToken] = useState<{ project: string; version: string; token: string }>()
  const { message, act, disabled, uncertainKey, pending, offline } = useAction()
  const projects = view.projects ?? []
  const project = projects.find((p) => p.projectId === target) ?? projects[0]
  useEffect(() => {
    if (project) {
      storeValue("sessionStorage", recent, project.projectId)
      if (target !== project.projectId) select(project.projectId)
    } else if (view.projects) storeValue("sessionStorage", recent, null)
  }, [recent, project, target, view.projects])
  const canRead =
    project?.projectId === delivery?.project &&
    project?.authzVersion === delivery?.version &&
    project?.permissions.includes("accounts:manage")
  useEffect(() => {
    if (!canRead || !delivery) {
      showToken(undefined)
      return
    }
    const timer = setTimeout(() => showToken(undefined), 120000)
    return () => clearTimeout(timer)
  }, [delivery, canRead])
  const menu = (
    <>
      <div className="inline">
        <Brand />
        <strong>{t("projects")}</strong>
      </div>
      {projects.map((p) => (
        <button
          type="button"
          className="project-row"
          key={p.projectId}
          aria-pressed={project === p}
          onClick={() => {
            select(p.projectId)
            showProjects(false)
          }}
        >
          <strong>{p.name}</strong>
          <small>{p.organizationId}</small>
        </button>
      ))}
      <button
        type="button"
        onClick={() => {
          showProjects(false)
          show(true)
        }}
      >
        <Icon name="plus" />
        {t("newProject")}
      </button>
      <a href="/auth/oidc/start?reauth=1">{t("reauth")}</a>
      <button
        type="button"
        disabled={disabled}
        onClick={() =>
          void act(async () => {
            await api("/auth/logout", z.unknown(), { body: {} })
            storeValue("sessionStorage", recent, null)
            clear()
          })
        }
      >
        {t("signOut")}
      </button>
      {!create && message}
    </>
  )
  return (
    <div className="shell team">
      <aside className="sidebar">{menu}</aside>
      <button type="button" className="project-trigger" onClick={() => showProjects(true)}>
        <Icon name="menu" />
        {t("projects")}
        <span className="ellipsis">{project?.organizationId}</span>
      </button>
      {switcher && (
        <Modal title={t("projects")} close={() => showProjects(false)}>
          {menu}
        </Modal>
      )}
      <div className="stage">
        {view.stale && view.verified && (
          <div className="notice" role="status">
            <span className="grow">{t("offline", { at: date(view.verified, "medium") })}</span>
            <button type="button" onClick={() => load()}>
              {t("retry")}
            </button>
          </div>
        )}
        {!view.projects && view.stale && !navigator.onLine ? (
          <div className="notice" role="status">
            {t("disconnected")}
          </div>
        ) : view.error && !view.projects ? (
          <LoadError error={view.error} retry={() => load()} />
        ) : project ? (
          <ProjectView
            refreshScope={() => load("invalidate")}
            reveal={(token) =>
              showToken({ project: project.projectId, version: project.authzVersion, token })
            }
            key={`${project.projectId}-${project.authzVersion}`}
            project={project}
            auth={auth}
            platform={platform}
            clear={clear}
          />
        ) : view.projects ? (
          <p>{t("noProject")}</p>
        ) : (
          <Loading />
        )}
      </div>
      {delivery && canRead && (
        <Modal title={t("copiedGrant")} close={() => showToken(undefined)}>
          <code>{delivery.token}</code>
          <Copy text={delivery.token} />
        </Modal>
      )}
      {create && (
        <Modal title={t("newProject")} close={() => show(false)}>
          <label>
            {t("organizationId")}
            <input
              disabled={pending || !!uncertainKey}
              value={org}
              onChange={(e) => set(e.target.value)}
            />
          </label>
          <label>
            {t("name")}
            <input
              disabled={pending || !!uncertainKey}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
          {message}
          <button
            type="button"
            disabled={pending || offline || (!uncertainKey && disabled) || !name || !org}
            onClick={() =>
              void act(async () => {
                const result = await api("/v2/projects", z.object({ projectId: z.string() }), {
                  body: { organizationId: org, name },
                  ...(uncertainKey ? { key: uncertainKey } : {}),
                })
                select(result.projectId)
                show(false)
                load("invalidate")
              }, uncertainKey)
            }
          >
            {t(uncertainKey ? "reviewReceipt" : "newProject")}
          </button>
        </Modal>
      )}
    </div>
  )
}
function ProjectView({
  project: p,
  auth,
  platform,
  clear,
  refreshScope,
  reveal,
}: {
  refreshScope: () => void
  reveal: (token: string) => void
  project: Project
  auth: Auth
  platform: Platform
  clear: () => void
}) {
  const { t, num } = useLocale()
  const available = tabs.filter((k) => !scopes[k] || p.permissions.includes(scopes[k]))
  const pick = () =>
    available.find((k) => location.hash === `#/admin/${k}`) ?? available[0] ?? "settings"
  const [tab, go] = useState<Tab>(pick)
  const tabRow = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (tab)
      tabRow.current
        ?.querySelector("[aria-current]")
        ?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [tab])
  const [status, notify] = useState<ProjectStatus>("syncing")
  const [rev, refresh] = useState(0)
  const [client, bind] = useState<SandboxClient>()
  const { keys, track } = useReceipts(auth.credentialId ?? "", p.projectId)
  const api = useMemo(
    () => teamClient(platform, auth, clear, p.projectId, track),
    [auth, platform, clear, p.projectId, track],
  )
  const renew = useRef(refreshScope)
  renew.current = refreshScope
  const feed = p.permissions.includes("events:read")
  useEffect(() => {
    const handle = () => go(pick())
    window.addEventListener("hashchange", handle)
    return () => window.removeEventListener("hashchange", handle)
  }, [p.authzVersion])
  useEffect(() => {
    const next = new SandboxClient("", {
      projectId: p.projectId,
      session: true,
      ...(auth.csrfToken ? { csrfToken: auth.csrfToken } : {}),
      track: (phase, receipt) => track(receipt.key, phase === "pending" || phase === "unknown"),
      authzVersion: p.authzVersion,
      expired: () => renew.current(),
      fetch: platform.fetch,
      baseUrl: platform.origin,
    })
    bind(next)
    const visibility = () => next.setVisible(!document.hidden)
    visibility()
    document.addEventListener("visibilitychange", visibility)
    return () => {
      next.close()
      document.removeEventListener("visibilitychange", visibility)
    }
  }, [platform, p.projectId, p.authzVersion, auth.csrfToken, track])
  useEffect(() => {
    if (!client || !feed) return
    const ac = new AbortController()
    void client
      .watchProject({
        signal: ac.signal,
        onStatus: (s) => {
          if (!ac.signal.aborted) notify(s)
        },
      })
      .catch(() => {
        if (!ac.signal.aborted) notify("offline")
      })
    return () => ac.abort()
  }, [client, feed, rev])
  const data = useSyncExternalStore(
    useCallback((cb) => client?.subscribe("projection", cb) ?? (() => {}), [client]),
    () => client?.peek("projection"),
  )
  const reload = () => {
    client?.invalidate("projection")
    refresh((n) => n + 1)
  }
  const [line, set] = useState("")
  const [submitted, showLatest] = useState(0)
  const [focusedRun, follow] = useState<RunView>()
  const observed = useCallback((row: RunView) => {
    follow((old) =>
      old?.runId === row.runId && BigInt(row.revision) > BigInt(old.revision) ? row : old,
    )
  }, [])
  const [volume, target] = useState("")
  const [drain, choose] = useState<NodeView>()
  const { act, message, disabled, resolveKey, offline } = useAction()
  const writesPaused = disabled || status === "revoked" || status === "offline" || (feed && !data)
  const usage = data?.usage
  return (
    <>
      <div className="row">
        <h1>{p.name}</h1>
        {feed && !offline && <Status value={status} />}
        <button type="button" onClick={reload}>
          {t("refresh")}
        </button>
      </div>
      <div className="tabs" ref={tabRow}>
        {available.map((k) => (
          <a key={k} href={`#/admin/${k}`} aria-current={k === tab ? "page" : undefined}>
            {t(k)}
          </a>
        ))}
      </div>
      {keys.map((k) => (
        <Review
          key={k}
          requestKey={k}
          api={api}
          close={() => {
            track(k, false)
            resolveKey(k)
            reload()
          }}
        />
      ))}
      {tab === "settings" ? (
        <>
          <Preferences />
          <a href="/source.tar.gz">{t("source")}</a>
        </>
      ) : tab === "workspaces" ? (
        client && status !== "revoked" ? (
          <Reader key={rev} client={client} project={p} retry={reload} />
        ) : (
          <Loading />
        )
      ) : tab === "runs" ? (
        <>
          {p.permissions.includes("runs:submit") && (
            <form
              className="card team-run"
              onSubmit={(e) => {
                e.preventDefault()
                if (!client || writesPaused || usage?.blocked) return
                void act(async () => {
                  let command: string[]
                  try {
                    command = parseCommand(line)
                  } catch {
                    throw { code: "invalidCommand" }
                  }
                  follow(await client.queue.submit({ command, ...(volume ? { volumeId: volume } : {}) }))
                  set((draft) => (draft === line ? "" : draft))
                  showLatest((n) => n + 1)
                })
              }}
            >
              <label>
                {t("literal")}
                <input
                  value={line}
                  required
                  onChange={(e) => set(e.target.value)}
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return
                    if (
                      isComposing(e.nativeEvent) ||
                      e.repeat ||
                      e.altKey ||
                      e.shiftKey ||
                      (e.metaKey && e.ctrlKey)
                    ) {
                      e.preventDefault()
                      return
                    }
                    if (e.metaKey || e.ctrlKey) {
                      e.preventDefault()
                      if (!writesPaused) e.currentTarget.form?.requestSubmit()
                    }
                  }}
                />
              </label>
              {p.volumeIds.length > 0 && (
                <div className="inline">
                  <button type="button" aria-pressed={!volume} onClick={() => target("")}>
                    {t("temporary")}
                  </button>
                  {p.volumeIds.map((id) => (
                    <button
                      type="button"
                      aria-pressed={volume === id}
                      key={id}
                      onClick={() => target(id)}
                    >
                      {id}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="submit"
                className="primary"
                disabled={writesPaused || !client || usage?.blocked}
              >
                <Icon name="run" />
                {t("run")}
              </button>
            </form>
          )}
          {message && <div className="stack">{message}</div>}
          {focusedRun && status !== "revoked" && <RunAnnouncement run={focusedRun} />}
          {data && client && status !== "revoked" && (
            <RunList
              key={`${rev}-${submitted}`}
              client={client}
              data={data}
              allowed={p.permissions.includes("runs:cancel")}
              disabled={writesPaused}
              focusedRun={focusedRun}
              observed={observed}
              cancel={(j) =>
                act(async () => {
                  follow(await client.queue.cancel(j.runId, j.revision))
                })
              }
            />
          )}
        </>
      ) : tab === "nodes" ? (
        <>
          {data?.nodes.map((n) => (
            <div key={n.nodeId} className="item">
              <code>{n.nodeId}</code>
              <Status value={n.state} />
              <span>
                {n.state === "ready" ? t("capacity") : t("activeSlots")} ·{" "}
                {num(n.state === "ready" ? n.capacity - n.active : n.active)}/{num(n.capacity)}
              </span>
              {p.permissions.includes("nodes:manage") && n.state === "ready" && (
                <button
                  type="button"
                  disabled={writesPaused || keys.length > 0}
                  onClick={() => choose(n)}
                >
                  {t("drain")}
                </button>
              )}
            </div>
          ))}
          {data?.nodes.length === 0 && <p>{t("empty")}</p>}
          {drain && (
            <NodeDrain
              node={drain}
              current={data?.nodes.find((n) => n.nodeId === drain.nodeId)}
              api={api}
              disabled={writesPaused || keys.length > 0}
              close={() => choose(undefined)}
              reload={reload}
            />
          )}
        </>
      ) : tab === "usage" ? (
        <>
          {usage && (
            <section className="card stack">
              {usage.blocked && <p className="warning">{t("budget_exceeded")}</p>}
              {(
                [
                  "spentMicros",
                  "reservedMicros",
                  "softLimitMicros",
                  "hardLimitMicros",
                  "unknown",
                ] as const
              ).map((k) => (
                <div className="row" key={k}>
                  {t(k)}
                  <code>{usage[k]}</code>
                </div>
              ))}
            </section>
          )}
          <Costs api={api} key={rev} />
        </>
      ) : tab === "transfer" ? (
        <Transfers api={api} ids={p.backupIds} key={rev} />
      ) : tab === "policies" ? (
        <Policies api={api} refresh={reload} key={rev} />
      ) : (
        <Directory reveal={reveal} api={api} tab={tab} project={p} key={tab + rev} />
      )}
      {!drain && tab !== "runs" && message}
    </>
  )
}
function Policies({ api, refresh }: { api: TeamRequest; refresh: () => void }) {
  const { t } = useLocale()
  const result = useRead(
    useCallback((signal) => api("policies", policy, { signal }), [api]),
    "policies",
  )
  const { act, disabled, message } = useAction()
  if (!result) return <Loading />
  if (result.error) return <LoadError error={result.error} retry={refresh} />
  const current = result.data?.policy
  if (!current) return <p>{t("scheduler_unavailable")}</p>
  return (
    <form
      className="card stack"
      onSubmit={(e) => {
        e.preventDefault()
        const body = Object.fromEntries(
          Array.from(new FormData(e.currentTarget), ([key, v]) => [key, Number(v)]),
        )
        void act(async () => {
          await api("policies", policy, { body, method: "PUT", revision: result.data?.revision ?? "" })
          refresh()
        })
      }}
    >
      {(["maxConcurrent", "maxQueued", "softLimitMicros", "hardLimitMicros"] as const).map((k) => (
        <label key={k}>
          {t(k)}
          <input
            type="number"
            required
            min={k.startsWith("max") ? 1 : 0}
            name={k}
            defaultValue={current[k]}
          />
        </label>
      ))}
      {message}
      <button type="submit" disabled={disabled}>
        {t("save")}
      </button>
    </form>
  )
}
function Directory({
  api,
  tab,
  project,
  reveal,
}: {
  reveal: (token: string) => void
  api: TeamRequest
  tab: "members" | "accounts" | "audit"
  project: Project
}) {
  const { t, date, list } = useLocale()
  const [cursor, next] = useState("")
  const [rev, reload] = useState(0)
  const endpoint = tab === "accounts" ? "service-accounts" : tab
  const [edit, choose] = useState<Member | "new">()
  const [remove, confirm] = useState<Account | Member>()
  const [role, change] = useState<string>("viewer")
  const [kind, select] = useState<"user" | "group">("user")
  const [identity, set] = useState("")
  const [volumes, target] = useState("")
  const [scopes, scope] = useState(["runs:read"])
  const [hours, lifetime] = useState(24)
  const { act, disabled, message } = useAction()
  const result = useRead(
    useCallback(
      async (signal) => {
        const url = endpoint + more(cursor)
        if (tab === "accounts") return api(url, page(account), { signal })
        if (tab === "members") return api(url, page(member), { signal })
        return api(url, page(audit), { signal })
      },
      [api, cursor, endpoint, tab],
    ),
    cursor + rev,
  )
  function update() {
    choose(undefined)
    confirm(undefined)
    set("")
    target("")
    reload((n) => n + 1)
  }
  const entries = result?.data
  if (!result) return <Loading />
  if (!entries) return <LoadError error={result.error} retry={update} />
  return (
    <section className="stack">
      <div className="row">
        <h2>{t(tab)}</h2>
        {tab !== "audit" ? (
          <button
            type="button"
            onClick={() => {
              set("")
              target("")
              change("viewer")
              scope(["runs:read"])
              choose("new")
            }}
          >
            {t(tab === "accounts" ? "newAccount" : "addMember")}
          </button>
        ) : (
          project.permissions.includes("audit:export") && (
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                void act(async () => {
                  const records = await api("audit/export", page(z.looseObject(audit.shape)), {
                    body: cursor ? { cursor } : {},
                  })
                  download(
                    new Blob([JSON.stringify(records)], { type: "application/json" }),
                    "audit.json",
                  )
                })
              }
            >
              {t("auditExport")}
            </button>
          )
        )}
      </div>
      {!entries.items.length && <p>{t("empty")}</p>}
      {entries.items.map((v) =>
        "actorId" in v ? (
          <div className="item" key={v.operationId + v.createdAt}>
            <div className="grow">
              <strong>{v.action}</strong>
              <small>
                {v.actorId} · {v.result} · {date(v.createdAt)}
              </small>
              <code>
                {v.resourceId} · {v.operationId}
              </code>
            </div>
          </div>
        ) : (
          <div className="item" key={v.id}>
            <span className="grow">
              <strong>{"role" in v ? v.subject : v.name}</strong>
              <small>{"role" in v ? v.role : `${list(v.permissions)} · ${date(v.expiresAt)}`}</small>
              <code>{v.id}</code>
            </span>
            {"role" in v && v.role === "operator" ? (
              <small>{t("operatorManaged")}</small>
            ) : (
              <>
                {"role" in v ? (
                  <button
                    type="button"
                    onClick={() => {
                      choose(v)
                      set(v.subject)
                      change(v.role)
                      target((v.volumeIds ?? []).join(","))
                    }}
                  >
                    {t("edit")}
                  </button>
                ) : (
                  !v.revokedAt && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        void act(async () => {
                          const issued = await api(`${endpoint}/${v.id}/rotate`, token, {
                            body: { ttlSeconds: hours * 3600 },
                            revision: v.revision,
                          })
                          update()
                          reveal(issued.token ?? "")
                        })
                      }
                    >
                      {t("rotate")}
                    </button>
                  )
                )}
                <button
                  type="button"
                  className="danger"
                  disabled={"revokedAt" in v && !!v.revokedAt}
                  onClick={() => confirm(v)}
                >
                  {t("revoke")}
                </button>
              </>
            )}
          </div>
        ),
      )}
      {entries.nextCursor && (
        <button type="button" onClick={() => next(entries.nextCursor ?? "")}>
          {t("next")}
        </button>
      )}
      {cursor && (
        <button type="button" onClick={() => next("")}>
          {t("back")}
        </button>
      )}
      {edit && (
        <Modal
          title={t(tab === "accounts" ? "accounts" : "members")}
          locked={false}
          close={() => choose(undefined)}
        >
          {edit === "new" && tab === "members" && (
            <Segments
              label={t("subject")}
              value={kind}
              items={[
                ["user", t("user")],
                ["group", t("group")],
              ]}
              onChange={select}
            />
          )}
          <label>
            {t(tab === "accounts" ? "name" : "subject")}
            <input disabled={edit !== "new"} value={identity} onChange={(e) => set(e.target.value)} />
          </label>
          {tab === "members"
            ? roles.map((k) => (
                <Choice
                  key={k}
                  title={t(k)}
                  hint={k}
                  selected={role === k}
                  icon="lock"
                  onClick={() => change(k)}
                />
              ))
            : permissions.map((k) => (
                <Toggle
                  key={k}
                  label={k}
                  value={scopes.includes(k)}
                  change={(on) => scope(on ? [...scopes, k] : scopes.filter((x) => x !== k))}
                />
              ))}
          {tab === "accounts" && (
            <label>
              {t("accountTTL")}
              <input
                type="number"
                min="1"
                max="720"
                value={hours}
                onChange={(e) => lifetime(Number(e.target.value))}
              />
            </label>
          )}
          {(tab === "accounts" || ["data-admin", "developer"].includes(role)) && (
            <label>
              {t("volumeIds")}
              <input value={volumes} onChange={(e) => target(e.target.value)} />
            </label>
          )}
          <p>{t("changeAccess")}</p>
          {message}
          <button
            type="button"
            className="primary"
            disabled={
              disabled ||
              !identity ||
              (tab === "accounts" && (!Number.isInteger(hours) || hours < 1 || hours > 720))
            }
            onClick={() =>
              void act(async () => {
                const volumeIds =
                  tab !== "accounts" && !["data-admin", "developer"].includes(role)
                    ? []
                    : volumes
                        .split(",")
                        .map((v) => v.trim())
                        .filter(Boolean)
                if (tab === "accounts") {
                  const issued = await api(endpoint, token, {
                    body: { name: identity, permissions: scopes, volumeIds, ttlSeconds: hours * 3600 },
                  })
                  reveal(issued.token ?? "")
                } else if (edit === "new")
                  await api(endpoint, z.unknown(), {
                    body: { kind, subject: identity, role, volumeIds },
                  })
                else
                  await api(`${endpoint}/${edit.id}`, z.unknown(), {
                    body: { role, volumeIds },
                    revision: edit.revision,
                    method: "PUT",
                  })
                update()
              })
            }
          >
            {t("confirmScope")}
          </button>
        </Modal>
      )}
      {remove && (
        <Modal title={t("revoke")} close={() => confirm(undefined)}>
          <code>{remove.id}</code>
          <p>{t("changeAccess")}</p>
          {message}
          <button
            type="button"
            className="danger"
            disabled={disabled}
            onClick={() =>
              void act(async () => {
                await api(
                  `${endpoint}/${remove.id}${"role" in remove ? "/remove" : "/revoke"}`,
                  z.unknown(),
                  { body: {}, revision: remove.revision },
                )
                update()
              })
            }
          >
            {t("confirm")}
          </button>
        </Modal>
      )}

      {!remove && !edit && message}
    </section>
  )
}
