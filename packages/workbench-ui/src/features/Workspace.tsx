// SPDX-License-Identifier: AGPL-3.0-only

import type { Volume } from "@sandbox/sdk"
import { Activity, type ReactNode, useEffect, useState } from "react"
import { Result, useData, useDialog, useInfo, useSession } from "../model/context.tsx"
import { download, useLocale } from "../model/locale.tsx"
import { jobLink, type View, workspace } from "../shell/routes.ts"
import { lazy, Panel, Status, useAction } from "../ui/Controls.tsx"
import { Icon } from "../ui/Icon.tsx"
import { Jobs } from "./Jobs.tsx"

const Files = lazy(() => import("./files/Files.tsx"))
const Terminal = lazy(() => import("./terminal/Terminal.tsx"))
const Backups = lazy(() => import("./Backups.tsx"))
const Delete = lazy(() => import("./Delete.tsx"))
function available(v: Volume) {
  return !v.storageError && !v.deletePending && (v.state === "stopped" || v.state === "ready")
}
export function Workspace({
  volume: v,
  view,
  tools,
  toggle,
}: {
  volume: Volume
  view: View
  tools: ReactNode
  toggle: ReactNode
}) {
  const { t } = useLocale()
  const info = useInfo()
  const open = useDialog()
  const jobs = useData("jobs")
  const latest = jobs.data?.find((j) => j.volumeId === v.id)
  const running = latest?.state === "running" || latest?.state === "recovery"
  const terminal = info.features.includes("terminal") || info.features.includes("pty")
  const [opened, record] = useState(view === "files")
  useEffect(() => {
    if (view === "files") record(true)
  }, [view])
  const selected = !terminal && view === "terminal" ? "runs" : view
  return (
    <>
      <header className="stage-header">
        <div className="inline grow">
          {tools}
          <h1 title={v.name}>{v.name}</h1>
          <Status value={v.state} />
        </div>
        {running && latest ? (
          <a className="button primary" href={jobLink(latest.id)}>
            {t("openJob")}
          </a>
        ) : !info.runnerReady ? (
          <a className="button" href="#/settings">
            {t("runner")}
          </a>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={!available(v)}
            onClick={() => open({ kind: "run", intent: { volumeId: v.id } })}
          >
            <Icon name="run" />
            {t("run")}
          </button>
        )}
        {toggle}
      </header>
      <div className="tabs">
        {(["files", "runs", "terminal", "backups"] as const).map((k) =>
          k === "terminal" && !terminal ? null : (
            <a href={workspace(v.id, k)} key={k} aria-current={selected === k ? "page" : undefined}>
              {t(k)}
            </a>
          ),
        )}
      </div>
      {v.deletePending ? (
        <p className="warning">{t("deleting")}</p>
      ) : (
        <>
          {(selected === "files" || opened) && (
            <Activity mode={selected === "files" ? "visible" : "hidden"}>
              <Panel>
                {available(v) ? (
                  <Files volume={v} />
                ) : (
                  <div className="center">
                    <p>{t("busyHint")}</p>
                    {latest && <a href={jobLink(latest.id)}>{t("openJob")}</a>}
                  </div>
                )}
              </Panel>
            </Activity>
          )}
          {selected === "runs" && <Jobs volumeId={v.id} />}
          {selected === "backups" && (
            <Panel>
              <Backups volume={v} />
            </Panel>
          )}
          {selected === "terminal" && (
            <Panel>
              {latest ? (
                <Terminal job={latest} key={latest.id} />
              ) : (
                <Result query={jobs.error ? { ...jobs, data: undefined } : jobs}>
                  {() => <div className="center">{t("empty")}</div>}
                </Result>
              )}
            </Panel>
          )}
        </>
      )}
    </>
  )
}
export function Protection({ volume: v }: { volume: Volume }) {
  const { t, date } = useLocale()
  const { client } = useSession()
  const info = useInfo()
  const { act, message, disabled, pending } = useAction()
  const [verified, set] = useState("")
  return (
    <section className="stack">
      <h2>{t("protect")}</h2>
      <strong className={v.dirtySince || v.backupError ? "warning" : ""}>
        {t(
          v.backupError
            ? "backupError"
            : !v.lastBackupAt
              ? "noBackup"
              : v.dirtySince
                ? "dirty"
                : "clean",
        )}
      </strong>
      {v.lastBackupAt && (
        <small>
          {t("lastBackup")} · {date(v.lastBackupAt)}
        </small>
      )}
      <p>
        {t(
          !info.backupConfigured
            ? "noTarget"
            : info.backupOnline
              ? info.backupIndependent
                ? "checkedTarget"
                : "configured"
              : "offlineTarget",
        )}
      </p>
      {v.storageError && <p className="warning">{t("storageError")}</p>}
      {!available(v) ? (
        <p>{t("busyHint")}</p>
      ) : (
        (!info.backupConfigured || info.backupOnline) && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => void act(async () => set((await client.backup(v.id)).id))}
          >
            <Icon name="backups" />
            {t(pending ? "pending" : "backup")}
          </button>
        )
      )}
      {verified && (
        <small role="status">
          {t("backupDone")} · {verified}
        </small>
      )}
      {message}
    </section>
  )
}
export function Inspector({ volume: v }: { volume: Volume }) {
  const { client } = useSession()
  const { t, bytes } = useLocale()
  const info = useInfo()
  const { act, message, disabled } = useAction()
  const [remove, set] = useState(false)
  return (
    <div className="stack scroll" key={v.id}>
      <Protection volume={v} />
      <section className="stack">
        <h2>{t("environment")}</h2>
        <code>{info.image}</code>
        <p>
          {info.limits.cpus} CPU · {info.limits.memoryMB} MiB · {info.limits.timeoutSeconds} s
        </p>
        <p>
          {t("isolation")} · {info.isolation}
        </p>
        <p>{info.network === "none" ? t("networkOff") : info.network}</p>
        <p>
          {t("volumeBytes")} · {bytes(info.limits.volumeBytes)}
        </p>
        {!info.runnerReady && <p className="warning">{t("runner_unavailable")}</p>}
      </section>
      <section className="stack">
        <code>{v.id}</code>
        <button
          type="button"
          disabled={!available(v) || disabled || (v.state === "stopped" && !info.runnerReady)}
          onClick={() => void act(() => (v.state === "stopped" ? client.wake(v.id) : client.stop(v.id)))}
        >
          <Icon name={v.state === "stopped" ? "run" : "stop"} />
          {t(v.state === "stopped" ? "wake" : "stop")}
        </button>
        <button
          type="button"
          disabled={!available(v) || disabled}
          onClick={() =>
            void act(async () => download(await client.exportVolume(v.id), v.id + ".rsvol"))
          }
        >
          {t("export")}
        </button>
        {info.admin && (
          <>
            <button
              type="button"
              className="danger"
              disabled={v.state !== "stopped" || v.deletePending || disabled}
              onClick={() => set(true)}
            >
              {t("removeVolume")}
            </button>
            {v.state !== "stopped" && <small>{t("stopFirst")}</small>}
          </>
        )}
        {message}
      </section>
      {remove && (
        <Panel>
          <Delete id={v.id} volume close={() => set(false)} />
        </Panel>
      )}
    </div>
  )
}
