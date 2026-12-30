// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom

import { EditorState } from "@codemirror/state"
import { loadLocale } from "@sandbox/i18n"
import { APIError } from "@sandbox/sdk"
import { fireEvent } from "@testing-library/dom"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { type ReactNode, StrictMode } from "react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import Delete from "../features/Delete.tsx"
import { Dialogs } from "../features/Dialogs.tsx"
import { watchCaret } from "../features/files/anchor.ts"
import { Login } from "../features/Login.tsx"
import Settings from "../features/Settings.tsx"
import { teamClient } from "../features/team/api.ts"
import { Costs } from "../features/team/Costs.tsx"
import { Reader } from "../features/team/Reader.tsx"
import Preview from "../features/terminal/Preview.tsx"
import { Protection } from "../features/Workspace.tsx"
import Shell from "../shell/Shell.tsx"
import { lazy, Panel, Segments, useAction } from "../ui/Controls.tsx"
import { Context, useData, useVolumes } from "./context.tsx"
import { LocaleContext, storeValue } from "./locale.tsx"
import { authenticate, type Session, watchDevice } from "./session.ts"

const origin = location.origin
function deferredValue<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, deny) => {
    resolve = accept
    reject = deny
  })
  return { promise, resolve, reject }
}
const locale = await loadLocale("en")
const { t } = locale
const preferences = {
  ...locale,
  theme: "system" as const,
  chooseLanguage: vi.fn(),
  chooseTheme: vi.fn(),
}
const info = {
  version: "v1",
  admin: true,
  credentialId: "admin",
  volumeId: "",
  image: "alpine:3.22",
  isolation: "docker",
  network: "none",
  sourceUrl: "/source.tar.gz",
  backupConfigured: false,
  backupOnline: false,
  runnerReady: true,
  features: [
    "jobs",
    "volumes",
    "files",
    "snapshots",
    "terminal",
    "credentials",
    "operations",
    "usage",
    "pairing",
  ],
  limits: {
    cpus: 1,
    memoryMB: 512,
    timeoutSeconds: 300,
    outputBytes: 65536,
    volumeBytes: 1073741824,
    concurrent: 2,
    volumes: 32,
  },
}
let session: Session | undefined
async function login(fetch: typeof window.fetch, changes: Partial<typeof info> = {}) {
  const adapter: typeof window.fetch = async (url, init) =>
    String(url).endsWith("/info") ? Response.json({ ...info, ...changes }) : fetch(url, init)
  session = await authenticate({ origin, locale, fetch: adapter }, "synthetic", true, vi.fn())
  return session
}
function wrapper(nodes: ReactNode) {
  return (
    <StrictMode>
      <LocaleContext.Provider value={preferences}>
        <Context.Provider value={session ? { ...session, logout: vi.fn() } : null}>
          {nodes}
        </Context.Provider>
      </LocaleContext.Provider>
    </StrictMode>
  )
}
beforeEach(() => {
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  session?.dispose()
  session = undefined
  vi.restoreAllMocks()
})
test("the sidebar only indicates a live connection while the session is online", async () => {
  const s = await login(async () => Response.json({ items: [] }))
  const view = render(wrapper(<Shell session={s} logout={vi.fn()} />))
  const link = await screen.findByText(t("connected"))
  const status = link.closest("a")
  expect(status?.querySelector(".dot")).toBeTruthy()
  act(() => s.store.setState({ offline: true }))
  expect(status?.querySelector(".dot")).toBeNull()
  expect(status?.textContent).toContain(t("disconnected"))
  expect(status?.textContent).not.toContain(t("connected"))
  act(() => s.store.setState({ offline: false }))
  expect(status?.querySelector(".dot")).toBeTruthy()
  expect(status?.textContent).toContain(t("connected"))
  view.unmount()
})

test("usage makes one scoped request per page and reuses only the confirmed window", async () => {
  const version = "1".repeat(64)
  const next = "2".repeat(64)
  const paths: URL[] = []
  const request: typeof window.fetch = async (url) => {
    const path = new URL(String(url), origin)
    paths.push(path)
    const paged = path.searchParams.has("cursor")
    const fresh = path.searchParams.get("summary") === "include" || paths.length === 3
    return Response.json({
      revision: paths.length < 3 ? version : next,
      items: [],
      ...(!paged && { nextCursor: "posting:2" }),
      ...(fresh && {
        costs: {
          from: path.searchParams.get("from"),
          to: path.searchParams.get("to"),
          byMeter: { volume_byte_ms: 12 },
          units: { volume_byte_ms: paths.length === 1 ? "278313880780800001" : 1024 },
          confirmedMicros: paths.length === 1 ? 12 : 14,
          rejectedMicros: 0,
          unknown: [],
          late: [],
          sourceIds: ["source-a", "source-b"],
          reversals: [],
          costPerSuccessMicros: null,
        },
      }),
    })
  }
  const api = teamClient({ fetch: request }, undefined, vi.fn(), "alpha")
  const view = render(
    <LocaleContext.Provider value={preferences}>
      <Costs api={api} />
    </LocaleContext.Provider>,
  )
  expect(await screen.findByText("12")).toBeTruthy()
  const largeTotal = "278,313,880,780,800,001"
  const volume = screen.getByRole("button", { name: "Workspace volumes · ≈ 72 GiB·h" })
  expect(volume.getAttribute("aria-expanded")).toBe("false")
  fireEvent.click(volume)
  expect(screen.getByText(largeTotal + " byte-ms").closest("[hidden]")).toBeNull()
  expect(view.container.textContent).toContain(largeTotal)
  expect(view.container.textContent).not.toContain("source-a")
  const ids = screen.getByRole("button", { name: t("sourceIds") + " · 2" })
  fireEvent.click(ids)
  expect(view.container.textContent).toContain("source-a")
  fireEvent.click(ids)
  expect(view.container.textContent).not.toContain("source-a")
  fireEvent.click(screen.getByRole("button", { name: t("nextPage") }))
  const first = await screen.findByRole("button", { name: t("previousPage") })
  expect(screen.getByText("12")).toBeTruthy()
  expect(view.container.textContent).toContain(largeTotal)
  fireEvent.click(first)
  expect(await screen.findByText("14")).toBeTruthy()
  expect(screen.getByRole("button", { name: "Workspace volumes · Under 0.1 GiB·h" })).toBeTruthy()
  expect(view.container.textContent).toContain("1,024")
  expect(view.container.textContent).not.toContain(largeTotal)
  fireEvent.click(screen.getByRole("button", { name: t("nextPage") }))
  expect(await screen.findByText("14")).toBeTruthy()
  expect(paths.map((p) => p.pathname)).toEqual(Array(4).fill("/v2/projects/alpha/ledger"))
  expect(paths.map((p) => p.searchParams.get("summary"))).toEqual(["include", version, version, next])
  expect(paths.map((p) => p.searchParams.get("cursor"))).toEqual([null, "posting:2", null, "posting:2"])
  fireEvent.click(screen.getByRole("button", { name: t("usageWindow") }))
  await screen.findByText("14")
  expect(paths.at(-1)?.searchParams.get("summary")).toBe("include")
})

test("a failed usage page retries its original cursor before navigating back", async () => {
  const reads: URLSearchParams[] = []
  const api = teamClient(
    {
      fetch: async (url) => {
        const params = new URL(String(url), origin).searchParams
        reads.push(params)
        if (reads.length === 3) throw Error("offline")
        const cursor = params.get("cursor")
        return Response.json({
          revision: "c".repeat(64),
          items: [],
          ...(cursor !== "second" && { nextCursor: cursor ? "second" : "first" }),
          ...(params.get("summary") === "include" && {
            costs: {
              from: params.get("from"),
              to: params.get("to"),
              byMeter: {},
              units: {},
              confirmedMicros: 1,
              rejectedMicros: 0,
              late: [],
              reversals: [],
              sourceIds: [],
              unknown: [],
              costPerSuccessMicros: null,
            },
          }),
        })
      },
    },
    undefined,
    vi.fn(),
    "project",
  )
  render(
    <LocaleContext.Provider value={preferences}>
      <Costs api={api} />
    </LocaleContext.Provider>,
  )
  const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }))
  await press(t("nextPage"))
  await press(t("nextPage"))
  expect(await screen.findByRole("alert")).toBeTruthy()
  expect(screen.queryByText(t("ledgerExport"))).toBeNull()
  await press(t("retry"))
  const heading = await screen.findByRole("heading", {
    name: t("ledger") + " · " + t("ledgerPage", { page: 3 }),
  })
  expect(document.activeElement).toBe(heading)
  await press(t("previousPage"))
  await press(t("previousPage"))
  expect(await screen.findByRole("button", { name: t("nextPage") })).toBeTruthy()
  expect(reads.map((p) => p.get("cursor"))).toEqual([null, "first", "second", "second", "first", null])
  expect(reads[3]?.get("summary")).toBe("include")
})

test("usage never displays a previous project's totals after a scope change or an invalid reply", async () => {
  const view = (name: string) => {
    const api = teamClient(
      {
        fetch: async (url) => {
          const params = new URL(String(url), origin).searchParams
          return Response.json({
            items: [],
            revision: "1".repeat(64),
            ...(name !== "other" && {
              costs: {
                from: params.get("from"),
                to: name === "bad" ? "wrong" : params.get("to"),
                byMeter: { volume_byte_ms: 37 },
                units:
                  name === "missing"
                    ? {}
                    : name === "extra"
                      ? { volume_byte_ms: 1, snapshot_byte_ms: 2 }
                      : {
                          volume_byte_ms:
                            name === "small"
                              ? "1"
                              : name === "unsafe"
                                ? 2 ** 53
                                : name === "zero"
                                  ? "09007199254740993"
                                  : 0,
                        },
                confirmedMicros: 37,
                rejectedMicros: 0,
                unknown: [],
                late: [],
                sourceIds: [],
                reversals: [],
                costPerSuccessMicros: null,
              },
            }),
          })
        },
      },
      undefined,
      vi.fn(),
      name,
    )
    return (
      <LocaleContext.Provider value={preferences}>
        <Costs api={api} />
      </LocaleContext.Provider>
    )
  }
  const current = render(view("alpha"))
  expect(await screen.findByText("37")).toBeTruthy()
  expect(screen.getByRole("button", { name: "Workspace volumes · 0 GiB·h" })).toBeTruthy()
  for (const name of ["other", "bad", "missing", "extra", "small", "unsafe", "zero"]) {
    current.rerender(view(name))
    expect(screen.queryByText("37")).toBeNull()
    expect(await screen.findByRole("alert")).toBeTruthy()
  }
})

test("device settings never subscribe to administrator usage or checkpoint status", async () => {
  const requests = vi.fn(async () => Response.json({ items: [] }))
  await login(requests, { credentialId: "phone", admin: false, backupConfigured: true })
  render(wrapper(<Settings />))
  expect(await screen.findByText(t("offlineTarget"))).toBeTruthy()
  expect(screen.queryByRole("button", { name: t("refreshUsage") })).toBeNull()
  expect(requests).not.toHaveBeenCalled()
})

test("usage distinguishes a checkpoint drain, copy, failure and last verified point", async () => {
  const timing = { count: 1, errors: 0, totalUs: 20, maxUs: 20 }
  const at = "2026-01-01T00:00:00Z"
  let extension: Record<string, unknown> = { checkpointPhase: "draining" }
  let unavailable = false
  const fetch = vi.fn(async (url: Parameters<typeof window.fetch>[0]) => {
    if (!String(url).endsWith("/usage")) return Response.json({ items: [] })
    if (unavailable) return Response.json({}, { status: 503 })
    return Response.json({
      running: 0,
      cleanupPending: 0,
      volumes: 1,
      snapshots: 3,
      changedVolumes: 0,
      backupWarnings: 0,
      backupErrors: 0,
      backupConfigured: true,
      backupOnline: !extension.lastCheckpointFailed,
      admissionPaused: !!extension.checkpointPhase,
      jobs: { completed: 1, succeeded: 1, interrupted: 0, wallMs: 10, allocatedCpuMs: 10 },
      operator: {
        production: false,
        startupUs: 0,
        api: timing,
        commit: timing,
        snapshot: timing,
        restore: timing,
        overload: 0,
        recoveryVolumes: 0,
        writeWindowExpired: 0,
        oldestChangeSeconds: 0,
        invalidSnapshots: 0,
        lastSnapshotReadbackAt: at,
        transfers: 0,
        reservedTransferBytes: 0,
        stateRevision: 42,
        checkpoint: timing,
        ...extension,
      },
    })
  })
  await login(fetch, { backupConfigured: true, backupOnline: true })
  render(wrapper(<Settings />))
  const refresh = () => fireEvent.click(screen.getByRole("button", { name: t("refreshUsage") }))
  expect(await screen.findByText(t("checkpointDraining"))).toBeTruthy()
  expect(screen.queryByText(t("checkpointPoint"))).toBeNull()
  extension = { checkpointPhase: "copying" }
  refresh()
  expect(await screen.findByText(t("checkpointCopying"))).toBeTruthy()
  extension = { lastCheckpointPoint: at, lastCheckpointFailed: true }
  refresh()
  expect(await screen.findByText(t("checkpointFailed"))).toBeTruthy()
  expect(screen.getByText(t("offlineTarget"))).toBeTruthy()
  expect(screen.queryByText(t("configured"))).toBeNull()
  expect(screen.getByText(t("backupFailedVolumes")).parentElement?.textContent).toContain("0")
  expect(screen.queryByText(t("backupError"))).toBeNull()
  const point = screen.getByText(t("checkpointPoint")).parentElement?.querySelector("time")
  expect(point?.dateTime).toBe(at)
  expect(point?.textContent).toBe(locale.date(at, "medium"))
  unavailable = true
  refresh()
  expect(await screen.findByText(t("usageStale"))).toBeTruthy()
  expect(screen.queryByText(t("checkpointFailed"))).toBeNull()
  unavailable = false
  extension = {}
  refresh()
  await waitFor(() => expect(screen.queryByText(t("usageStale"))).toBeNull())
  expect(screen.queryByText(t("checkpointPoint"))).toBeNull()
  expect(screen.queryByText(t("checkpointCopying"))).toBeNull()
  expect(screen.queryByText(t("offlineTarget"))).toBeNull()
  expect(screen.getByText(t("configured"))).toBeTruthy()
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/usage"))).toHaveLength(5)
})

test("a verified local snapshot still explains where the data lives", async () => {
  await login(vi.fn())
  const at = "2026-01-01T00:00:00Z"
  render(
    wrapper(
      <Protection
        volume={{ id: "v", name: "Garden", state: "stopped", createdAt: at, lastBackupAt: at }}
      />,
    ),
  )
  expect(screen.getByText(t("clean"))).toBeTruthy()
  expect(screen.getByText(t("noTarget"))).toBeTruthy()
  expect(screen.queryByText(t("configured"))).toBeNull()
})

test("pairing starts only on intent and cancellation stops polling", async () => {
  const connect = vi.fn()
  const request = vi.fn(async () =>
    Response.json(
      { verifier: "test", code: "ABCD1234", expiresAt: new Date(Date.now() + 20000).toISOString() },
      { status: 201 },
    ),
  )
  render(
    wrapper(
      <Login platform={{ origin, locale, fetch: request }} connect={connect} secure expired={false} />,
    ),
  )
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(t("pair")))
  // The first intent also loads the SDK chunk in a cold test worker.
  await screen.findByText("ABCD 1234", {}, { timeout: 4000 })
  fireEvent.click(screen.getByText(t("cancel")))
  await screen.findByText(t("pair"))
  expect(connect).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(1)
})
test("tab storage can be disabled and admin tokens never persist", async () => {
  await login(vi.fn())
  expect(sessionStorage.getItem("sandbox.access")).toBeNull()
  session?.dispose()
  // A prior device sign-in may have already bound the storage methods.
  // Exercise a blocked tab at the access boundary, independent of test order.
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("Storage disabled", "SecurityError")
  })
  expect(storeValue("sessionStorage", "x", "value")).toBeNull()
  const child = await login(vi.fn(), { admin: false, credentialId: "member" })
  expect(child.remembered).toBe(false)
})
test("three strict subscribers share a read and preserve other readers after one leaves", async () => {
  const deferred = deferredValue<Response>()
  const request = vi.fn(() => deferred.promise)
  await login(request)
  function Jobs() {
    const { data } = useData("jobs")
    return <span>{data?.length ?? "pending"}</span>
  }
  const view = render(
    wrapper(
      <>
        <Jobs />
        <Jobs />
        <Jobs />
      </>,
    ),
  )
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  view.rerender(
    wrapper(
      <>
        <Jobs />
        <Jobs />
      </>,
    ),
  )
  deferred.resolve(Response.json({ items: [] }))
  await waitFor(() => expect(screen.getAllByText("0")).toHaveLength(2))
  expect(request).toHaveBeenCalledTimes(1)
})
test("single-volume observers never enumerate and remove stale content on a background denial", async () => {
  const row = { id: "v", name: "test", state: "stopped", createdAt: "2026-01-01T00:00:00Z" }
  const request = vi.fn(async (url: RequestInfo | URL) =>
    String(url).endsWith("/volumes/v") ? Response.json(row) : Response.json({ items: [] }),
  )
  const s = await login(request, { admin: false, credentialId: "device", volumeId: "v" })
  function List() {
    const { data, error } = useVolumes()
    return <span>{error ? "denied" : data?.[0]?.name}</span>
  }
  render(wrapper(<List />))
  await screen.findByText("test")
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(
    Response.json({ error: { code: "forbidden", message: "denied" } }, { status: 403 }),
  )
  act(() => s.client.invalidate(["volume", "v"]))
  await screen.findByText("denied")
  expect(s.client.peek(["volume", "v"])).toBeUndefined()
})
test("approved downloads require an explicit choice and stay scoped to this workspace", async () => {
  const row = { id: "v", name: "test", state: "ready", createdAt: "2026-01-01T00:00:00Z" }
  const choice = {
    id: "build",
    name: "Build report",
    version: "1",
    volumeIds: ["v"],
    image: "local",
    workdir: ".",
    lockFile: "pnpm-lock.yaml",
    packageManager: "pnpm",
    excluded: [],
    inputSHA256: "a".repeat(64),
    inputBytes: 256,
  }
  const s = await login(
    async (url) => {
      if (String(url).endsWith("/templates"))
        return Response.json({
          items: [{ ...choice, id: "second", name: "Other", volumeIds: ["other"] }, choice],
        })
      return Response.json({ items: [row] })
    },
    { features: [...info.features, "templates", "template-fetch"] },
  )
  const run = vi.spyOn(s.client, "runTemplate").mockRejectedValue(new Error("stop after selection"))
  render(wrapper(<Dialogs dialog={{ kind: "run", intent: { volumeId: "v" } }} />))
  fireEvent.click(await screen.findByText(t("template")))
  await screen.findByText("Build report")
  expect(screen.queryByText("Other")).toBeNull()
  const launch = screen.getByText(t("launch")) as HTMLButtonElement
  expect(launch.disabled).toBe(true)
  fireEvent.click(screen.getByText(t("templateInput", { size: "256 B" }), { exact: false }))
  await waitFor(() => expect(launch.disabled).toBe(false))
  fireEvent.click(launch)
  await waitFor(() => expect(run).toHaveBeenCalledTimes(1))
  expect(run.mock.calls[0]?.[0]).toMatchObject({
    volumeId: "v",
    templateId: "build",
    version: "1",
    inputSHA256: choice.inputSHA256,
  })
})
test("destruction requires an exact identifier and focus is restored", async () => {
  const s = await login(vi.fn())
  const remove = vi.spyOn(s.client, "removeSnapshot").mockRejectedValue(new Error("offline"))
  const initial = document.createElement("button")
  document.body.append(initial)
  initial.focus()
  const view = render(wrapper(<Delete id="snap-one" close={vi.fn()} />))
  const input = screen.getByRole("textbox")
  const danger = screen.getByText(t("delete")) as HTMLButtonElement
  fireEvent.change(input, { target: { value: "snap-one " } })
  expect(danger.disabled).toBe(true)
  fireEvent.change(input, { target: { value: "snap-one" } })
  fireEvent.click(danger)
  await screen.findByRole("alert")
  expect(remove).toHaveBeenCalledExactlyOnceWith("snap-one")
  view.unmount()
  expect(document.activeElement).toBe(initial)
  initial.remove()
})
test("an uncertain write cannot be repeated on a double click", async () => {
  const promise = deferredValue<void>()
  const send = vi.fn(() => promise.promise)
  function Send() {
    const { act, disabled, message } = useAction()
    return (
      <>
        <button type="button" disabled={disabled} onClick={() => void act(send)}>
          Send
        </button>
        {message}
      </>
    )
  }
  render(wrapper(<Send />))
  const button = screen.getByText("Send")
  fireEvent.click(button)
  fireEvent.click(button)
  promise.reject({ key: "pending-op" })
  await screen.findByRole("alert")
  fireEvent.click(button)
  expect(send).toHaveBeenCalledTimes(1)
})
test("only the matching receipt releases an uncertain intent without replaying it", async () => {
  const send = vi.fn().mockRejectedValueOnce({ key: "original" }).mockResolvedValueOnce(undefined)
  function Form() {
    const { act, disabled, resolveKey, uncertainKey } = useAction()
    return (
      <>
        <button type="button" disabled={disabled} onClick={() => void act(send)}>
          Submit
        </button>
        {uncertainKey && (
          <>
            <button type="button" onClick={() => resolveKey("different")}>
              Other
            </button>
            <button type="button" onClick={() => resolveKey(uncertainKey)}>
              Checked
            </button>
          </>
        )}
      </>
    )
  }
  render(wrapper(<Form />))
  const submit = screen.getByText("Submit") as HTMLButtonElement
  fireEvent.click(submit)
  fireEvent.click(await screen.findByText("Other"))
  expect(submit.disabled).toBe(true)
  fireEvent.click(screen.getByText("Checked"))
  expect(submit.disabled).toBe(false)
  expect(send).toHaveBeenCalledTimes(1)
})
test("keyboard segments support wraparound and preserve focus", () => {
  const change = vi.fn()
  render(
    wrapper(
      <Segments
        value="dark"
        onChange={change}
        label="mode"
        items={[
          ["dark", "Dark"],
          ["light", "Light"],
        ]}
      />,
    ),
  )
  fireEvent.keyDown(screen.getByText("Dark"), { key: "ArrowLeft" })
  expect(change).toHaveBeenCalledWith("light")
  expect(document.activeElement).toBe(screen.getByText("Light"))
})
test("a failed lazy panel can retry without replacing its sibling or replaying a write", async () => {
  const request = vi
    .fn(async () => ({ default: () => <p>loaded</p> }))
    .mockRejectedValueOnce(new Error("missing chunk"))
  const Test = lazy(request)
  vi.spyOn(console, "error").mockImplementation(() => {})
  render(
    wrapper(
      <>
        <input aria-label="draft" defaultValue="keep" />
        <Panel>
          <Test />
        </Panel>
      </>,
    ),
  )
  const draft = screen.getByRole("textbox")
  fireEvent.click(await screen.findByText(t("tryAgain")))
  await screen.findByText("loaded")
  expect(screen.getByRole("textbox")).toBe(draft)
  expect(request).toHaveBeenCalledTimes(2)
})

test("a missing route chunk leaves navigation usable without manual retry or reloading", async () => {
  const broken = vi.fn(async (): Promise<{ default: () => null }> => {
    throw new Error("retired chunk")
  })
  const Retired = lazy(broken)
  vi.spyOn(console, "error").mockImplementation(() => {})
  const page = (scope: string, label: string) =>
    wrapper(
      <Panel scope={scope}>
        <input aria-label={label} />
      </Panel>,
    )
  const view = render(page("list", "before"))
  const input = screen.getByRole("textbox")
  view.rerender(page("files", "after"))
  expect(screen.getByRole("textbox")).toBe(input)
  view.rerender(
    wrapper(
      <Panel scope="retired">
        <Retired />
      </Panel>,
    ),
  )
  await screen.findByText(t("tryAgain"))
  view.rerender(page("files", "back"))
  expect(screen.getByLabelText("back")).toBeTruthy()
  expect(broken).toHaveBeenCalledTimes(1)
})

test.each([
  ["viewer", false],
  ["developer", true],
] as const)(
  "project reader enforces %s file scope and does not request unassigned content",
  async (role, files) => {
    const request = vi.fn<typeof window.fetch>(async (path) => {
      const resource = new URL(String(path), origin).pathname
      if (resource === "/v1/volumes")
        return Response.json({
          items: [{ name: "Orchid", id: "orchid", state: "stopped", createdAt: "2026-01-01T00:00:00Z" }],
        })
      if (resource === "/v1/snapshots") return Response.json({ items: [] })
      if (resource === "/v1/volumes/orchid/files")
        return Response.json({ items: [{ path: "hello.txt", size: 5 }] })
      return new Response(null, { status: 403 })
    })
    const client = (await login(request)).client
    const project = {
      organizationId: "garden",
      projectId: "design",
      name: "Design",
      roles: [role],
      permissions: files ? ["volumes:read", "files:read"] : ["volumes:read"],
      volumeIds: ["orchid"],
      backupIds: [],
      authzVersion: "1",
      revision: "1",
    }
    render(wrapper(<Reader project={project} retry={vi.fn()} client={client} />))
    fireEvent.click(await screen.findByText("Orchid"))
    await screen.findByText(files ? "hello.txt" : t("empty"))
    expect(!!screen.queryByText(t("files"))).toBe(files)
    expect(request.mock.calls.some(([url]) => String(url).includes("/orchid/files"))).toBe(files)
  },
)

test("dialog and wizard progress share the visible title even after a remount", async () => {
  await login(vi.fn())
  const view = render(wrapper(<Dialogs dialog={{ kind: "new" }} />))
  const title = screen.getByRole("heading", { name: t("new") })
  expect(title.id).toBeTruthy()
  expect(screen.getByRole("progressbar", { name: t("new") }).getAttribute("aria-labelledby")).toBe(
    title.id,
  )
  expect(screen.getByRole("dialog", { name: t("new") }).contains(document.activeElement)).toBe(true)
  view.unmount()
  expect(document.querySelector("dialog[open]")).toBeNull()
})

test("a withdrawn download cannot select another template or reuse prior approval", async () => {
  const row = { id: "v", name: "test", state: "ready", createdAt: "2026-01-01T00:00:00Z" }
  const item = {
    id: "build",
    name: "Remote",
    version: "1",
    volumeIds: ["v"],
    image: "local",
    workdir: ".",
    lockFile: "pnpm-lock.yaml",
    packageManager: "pnpm",
    excluded: [],
  }
  const caps = { features: [...info.features, "templates", "template-fetch"] }
  const s = await login(
    async (url) =>
      Response.json({
        items: String(url).endsWith("/templates")
          ? [
              { ...item, inputSHA256: "a".repeat(64), inputBytes: 256 },
              { ...item, id: "local", name: "Offline" },
            ]
          : [row],
      }),
    caps,
  )
  const run = vi.spyOn(s.client, "runTemplate")
  render(wrapper(<Dialogs dialog={{ kind: "run", intent: { volumeId: "v" } }} />))
  fireEvent.click(await screen.findByText(t("template")))
  fireEvent.click(await screen.findByText("Remote"))
  const launch = screen.getByText(t("launch")) as HTMLButtonElement
  await waitFor(() => expect(launch.disabled).toBe(false))
  async function change(features: string[]) {
    caps.features = [...info.features, ...features]
    await act(async () => {
      await s.client.info({ force: true })
    })
  }
  await change(["templates"])
  expect(screen.queryByText("Remote")).toBeNull()
  expect(screen.getByText("Offline").closest("button")?.getAttribute("aria-pressed")).toBe("false")
  expect(launch.disabled).toBe(true)
  await change(["templates", "template-fetch"])
  expect(launch.disabled).toBe(true)
  fireEvent.click(screen.getByText("Offline"))
  expect(launch.disabled).toBe(false)
  await change([])
  expect(screen.queryByText("Offline")).toBeNull()
  if (!launch.form) throw Error("missing form")
  fireEvent.submit(launch.form)
  expect(run).not.toHaveBeenCalled()
  expect(launch.disabled).toBe(true)
})

test("a run cannot save a draft after conditional writes are withdrawn", async () => {
  const caps = { features: [...info.features, "file-revisions"] }
  const s = await login(
    async () =>
      Response.json({
        items: [{ id: "v", name: "demo", state: "ready", createdAt: "2026-01-01T00:00:00Z" }],
      }),
    caps,
  )
  s.store.setState({
    draft: { volumeId: "v", path: "draft", original: "old", text: "new", etag: "tag" },
  })
  const write = vi.spyOn(s.client, "writeFile")
  const run = vi.spyOn(s.client, "run")
  render(wrapper(<Dialogs dialog={{ kind: "run", intent: { volumeId: "v" } }} />))
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "pwd" } })
  fireEvent.click(screen.getByText(t("saveRun")))
  const launch = screen.getByText(t("launch")) as HTMLButtonElement
  await waitFor(() => expect(launch.disabled).toBe(false))
  caps.features = info.features
  await act(async () => {
    await s.client.info({ force: true })
  })
  expect(launch.disabled).toBe(true)
  if (!launch.form) throw Error("missing form")
  fireEvent.submit(launch.form)
  expect(write).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  expect(s.store.getState().draft?.text).toBe("new")
  fireEvent.click(screen.getByText(t("useServer")))
  expect(launch.disabled).toBe(false)
})

test("the name field and submit action agree on the UTF-8 boundary", async () => {
  const s = await login(vi.fn())
  const submit = vi.spyOn(s.client, "create")
  render(wrapper(<Dialogs dialog={{ kind: "new" }} />))
  const name = screen.getByRole("textbox", { name: t("name") })
  const create = screen.getByRole("button", { name: t("create") }) as HTMLButtonElement
  fireEvent.change(name, { target: { value: "花".repeat(41) } })
  expect(create.disabled).toBe(true)
  expect(name.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id)
  if (!create.form) throw Error("missing form")
  fireEvent.submit(create.form)
  expect(submit).not.toHaveBeenCalled()
  fireEvent.change(name, { target: { value: "花".repeat(40) } })
  expect(create.disabled).toBe(false)
  expect(screen.queryByRole("alert")).toBeNull()
})

async function previewDialog() {
  const { client } = await login(vi.fn())
  const target = "http://127.0.0.2:7610"
  const grant = {
    previewId: "preview_one",
    expiresAt: new Date(Date.now() + 30000).toISOString(),
    ticket: "single-use",
    url: `${target}/preview_one`,
    port: 8123,
  }
  const create = vi.spyOn(client, "preview").mockResolvedValue(grant)
  const revoke = vi.spyOn(client, "revokePreview").mockResolvedValue(undefined)
  render(wrapper(<Preview id="job_test" ports={[8123, 8080]} />))
  const click = (label: Parameters<typeof t>[0]) =>
    fireEvent.click(screen.getByRole("button", { name: t(label) }))
  click("preview")
  const submit = async () => {
    await act(async () => {
      click("confirm")
    })
  }
  return { create, revoke, click, submit, grant, target }
}
test("a preview uses the allowed ports, survives dismissal and expires without a popup", async () => {
  const { click, submit, create, grant } = await previewDialog()
  const port = screen.getByRole("spinbutton") as HTMLInputElement
  expect(port.value).toBe("8123")
  fireEvent.change(port, { target: { value: "3100" } })
  await submit()
  expect(screen.getByRole("alert").textContent).toContain(t("port_not_allowed"))
  expect(create).not.toHaveBeenCalled()
  fireEvent.change(port, { target: { value: "8123" } })
  vi.useFakeTimers()
  try {
    await submit()
    expect(create).toHaveBeenCalledWith("job_test", 8123)
    click("close")
    click("preview")
    expect(screen.getByText(t("previewOpen"))).toBeTruthy()
    click("close")
    act(() => vi.advanceTimersByTime(Date.parse(grant.expiresAt) - Date.now() + 1))
    click("preview")
    expect(screen.getByText(t("previewExpired"))).toBeTruthy()
    expect(screen.queryByText(t("previewOpen"))).toBeNull()
    expect(create).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})
test("only the correct preview window gets the ticket once and a spent view is never called revoked", async () => {
  const { click, submit, revoke, grant, target } = await previewDialog()
  const postMessage = vi.fn()
  const popup = { postMessage, closed: false } as unknown as Window
  const launch = vi.spyOn(window, "open").mockReturnValueOnce(null).mockReturnValue(popup)
  await submit()
  click("previewOpen")
  expect(screen.getByText(t("previewBlocked"))).toBeTruthy()
  click("previewOpen")
  expect(launch).toHaveBeenCalledWith(grant.url, "_blank")
  const signal = (origin = target, source: Window = popup, data = "sandbox-preview-ready") =>
    window.dispatchEvent(new MessageEvent("message", { origin, source, data }))
  act(() => {
    signal(location.origin)
    signal(target, window)
    signal(target, popup, "wrong")
  })
  expect(postMessage).not.toHaveBeenCalled()
  act(() => {
    signal()
    signal()
  })
  expect(postMessage).toHaveBeenCalledTimes(1)
  expect(postMessage).toHaveBeenCalledWith({ ticket: grant.ticket }, target)
  expect(screen.getByText(t("previewSent"))).toBeTruthy()
  expect(screen.queryByText(t("previewOpen"))).toBeNull()
  expect(screen.queryByText(t("revoke"))).toBeNull()
  revoke.mockRejectedValueOnce(new APIError(404, "not_found"))
  await act(async () => {
    click("previewCancel")
  })
  expect(revoke).toHaveBeenCalledWith("job_test", grant.previewId)
  expect(screen.getByText(t("previewEnded"))).toBeTruthy()
  expect(screen.queryByText(t("revoked"))).toBeNull()
  expect(screen.queryByRole("alert")).toBeNull()
})
test("revoking a waiting preview removes its handshake listener before the server replies", async () => {
  const { click, submit, revoke, target } = await previewDialog()
  const pending = deferredValue<void>()
  const postMessage = vi.fn()
  const popup = { postMessage, closed: false } as unknown as Window
  vi.spyOn(window, "open").mockReturnValue(popup)
  revoke.mockReturnValue(pending.promise)
  await submit()
  click("previewOpen")
  click("revoke")
  window.dispatchEvent(
    new MessageEvent("message", { origin: target, source: popup, data: "sandbox-preview-ready" }),
  )
  expect(postMessage).not.toHaveBeenCalled()
  await act(async () => pending.resolve())
  expect(screen.getByText(t("revoked"))).toBeTruthy()
  expect(screen.queryByText(t("previewOpen"))).toBeNull()
})

test("visible device checks stop while hidden or disconnected, resume promptly, and release observers", async () => {
  const s = await login(vi.fn(), { admin: false, features: [...info.features, "device-check"] })
  const probe = vi.spyOn(s.client, "checkAccess").mockResolvedValue(undefined)
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false)
  vi.useFakeTimers()
  const stop = watchDevice(s)
  try {
    await vi.advanceTimersByTimeAsync(3999)
    expect(probe).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(probe).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(true)
    document.dispatchEvent(new Event("visibilitychange"))
    await vi.advanceTimersByTimeAsync(8000)
    expect(probe).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event("visibilitychange"))
    await vi.advanceTimersByTimeAsync(0)
    expect(probe).toHaveBeenCalledTimes(2)
    probe.mockRejectedValueOnce(new TypeError("disconnected"))
    await vi.advanceTimersByTimeAsync(8000)
    expect(probe).toHaveBeenCalledTimes(3)
    expect(s.store.getState().offline).toBe(true)
    expect(s.active()).toBe(true)
    s.store.setState({ offline: false })
    stop?.()
    document.dispatchEvent(new Event("visibilitychange"))
    await vi.advanceTimersByTimeAsync(8000)
    expect(probe).toHaveBeenCalledTimes(3)
  } finally {
    stop?.()
    vi.useRealTimers()
  }
})
test("administrator and legacy sessions do not start a device check loop", async () => {
  const s = await login(vi.fn())
  expect(watchDevice({ ...s, identity: { ...s.identity, admin: false } })).toBeUndefined()
  expect(watchDevice({ ...s, identity: { ...s.identity, features: ["device-check"] } })).toBeUndefined()
})

test("a shrinking editor follows a visible caret without taking over a scrolled view", () => {
  const box = document.createElement("div")
  let height = 300
  Object.defineProperty(box, "clientHeight", { get: () => height })
  vi.spyOn(box, "getBoundingClientRect").mockReturnValue(new DOMRect(5, 20, 300, 300))
  const editor = {
    scrollDOM: box,
    state: EditorState.create({ doc: "notes" }),
    hasFocus: true,
    compositionStarted: false,
    scaleY: 1,
    coordsAtPos: vi.fn(() => ({ top: 295, bottom: 310, left: 20, right: 20 })),
  }
  const disconnect = vi.fn()
  let resize!: () => void
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe() {}
      disconnect = disconnect
    },
  )
  try {
    const stop = watchCaret(editor)
    height = 240
    resize()
    expect(box.scrollTop).toBe(52)
    box.scrollTop = 0
    height = 220
    resize()
    expect(box.scrollTop).toBe(0)
    for (const change of [
      { hasFocus: false },
      { compositionStarted: true },
      { state: EditorState.create({ doc: "notes", selection: { anchor: 0, head: 2 } }) },
    ]) {
      const original = { ...editor }
      Object.assign(editor, change)
      height = 300
      resize()
      height = 220
      resize()
      expect(box.scrollTop).toBe(0)
      Object.assign(editor, original)
    }
    stop()
    expect(disconnect).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})
