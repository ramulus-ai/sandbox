// SPDX-License-Identifier: AGPL-3.0-only

import type { Credential } from "@sandbox/sdk"
import { useState } from "react"
import { Result, useData, useDialog, useInfo, useSession } from "../model/context.tsx"
import { download, useLocale } from "../model/locale.tsx"
import { Disclosure, Modal, useAction } from "../ui/Controls.tsx"
import { Preferences } from "./Login.tsx"
export default function Settings() {
  const { logout, store } = useSession()
  const { t, date } = useLocale()
  const info = useInfo()
  const query = useData("info")
  const usage = useData("usage", info.admin)
  // Both projections include the destination. Refreshing either section
  // should show the newest observation without another runner probe.
  const target = usage.data && (usage.updatedAt ?? 0) >= (query.updatedAt ?? 0) ? usage.data : info
  const [confirm, ask] = useState(false)
  return (
    <div className="content stack">
      {confirm && (
        <Modal title={t("signOut")} close={() => ask(false)}>
          <code>{store.getState().draft?.path}</code>
          <p>{t("reset")}</p>
          <button type="button" className="danger" onClick={logout}>
            {t("signOut")}
          </button>
        </Modal>
      )}
      <section className="card stack">
        <div className="row">
          <strong>{t(info.admin ? "admin" : "device")}</strong>
          <button
            type="button"
            onClick={() => {
              const d = store.getState().draft
              if (!d || d.text === d.original) logout()
              else ask(true)
            }}
          >
            {t("signOut")}
          </button>
        </div>
        <code>
          {info.credentialId} · {info.volumeId || t("allAccess")}
        </code>
        {info.credentialExpiresAt && (
          <p>
            {t("expires")} · {date(info.credentialExpiresAt)}
          </p>
        )}
        <Preferences />
      </section>
      <section className="card stack">
        <div className="row">
          <h2>{t("server")}</h2>
          <button type="button" onClick={query.retry}>
            {t("refresh")}
          </button>
        </div>
        <code>
          {location.origin} · {info.version}
        </code>
        <p>
          {t("runner")} · {t(info.runnerReady ? "ready" : "unavailable")}
        </p>
        <code>
          {t("image")} · {info.image}
        </code>
        <p>
          {t("limits")} · {info.limits.cpus} CPU · {info.limits.memoryMB} MiB ·{" "}
          {info.limits.timeoutSeconds} s
        </p>
        <p>
          {t(
            !target.backupConfigured ? "noTarget" : target.backupOnline ? "configured" : "offlineTarget",
          )}
        </p>
        <footer>
          <a href="/source.tar.gz">{t("source")}</a>
          <a href="/classic">{t("classic")}</a>
        </footer>
      </section>
      {info.admin && <Admin usage={usage} />}
    </div>
  )
}
function Admin({ usage }: { usage: ReturnType<typeof useData<"usage">> }) {
  const { t, date, num } = useLocale()
  const { client } = useSession()
  const devices = useData("credentials")
  const open = useDialog()
  const [selected, set] = useState<Credential>()
  const { act, pending, disabled, message } = useAction()
  return (
    <>
      <section className="card stack">
        <div className="row">
          <h2>{t("devices")}</h2>
          <button type="button" className="primary" onClick={() => open({ kind: "grant" })}>
            {t("approve")}
          </button>
        </div>
        <Result query={devices}>
          {(rows) =>
            rows.length ? (
              rows.map((c) => (
                <div className="item" key={c.id}>
                  <span className="grow">
                    <strong>{c.name}</strong>
                    <small>{c.id}</small>
                    <p>{c.volumeId || t("allAccess")}</p>
                    <small>
                      {t("expires")} · {date(c.expiresAt)}
                    </small>
                  </span>
                  <button type="button" className="danger" disabled={c.revoked} onClick={() => set(c)}>
                    {t(c.revoked ? "revoked" : "revoke")}
                  </button>
                </div>
              ))
            ) : (
              <p>{t("empty")}</p>
            )
          }
        </Result>
      </section>
      {selected && (
        <Modal title={t("revoke")} close={() => set(undefined)} locked={pending}>
          <strong>{selected.name}</strong>
          <code>{selected.id}</code>
          <p>{t("revokeTip")}</p>
          {message}
          <button
            type="button"
            className="danger"
            disabled={disabled}
            onClick={() =>
              void act(async () => {
                await client.revoke(selected.id)
                set(undefined)
              })
            }
          >
            {t("confirm")}
          </button>
        </Modal>
      )}
      <section className="card stack">
        <div className="row">
          <h2>{t("usage")}</h2>
          <button type="button" onClick={usage.retry} aria-label={t("refreshUsage")}>
            {t("refresh")}
          </button>
        </div>
        <Result query={usage}>
          {(u) => (
            <>
              {usage.error ? (
                <p className="warning" role="status">
                  {t("usageStale")}
                </p>
              ) : u.operator?.checkpointPhase ? (
                <p className="notice" role="status">
                  {t(
                    u.operator.checkpointPhase === "draining"
                      ? "checkpointDraining"
                      : u.operator.checkpointPhase === "copying"
                        ? "checkpointCopying"
                        : "checkpoint_busy",
                  )}
                </p>
              ) : u.operator?.lastCheckpointFailed ? (
                <p className="warning" role="status">
                  {t("checkpointFailed")}
                </p>
              ) : null}
              <dl>
                {u.operator?.lastCheckpointPoint && (
                  <div className="row">
                    <dt>{t("checkpointPoint")}</dt>
                    <dd>
                      <time dateTime={u.operator.lastCheckpointPoint}>
                        {date(u.operator.lastCheckpointPoint, "medium")}
                      </time>
                    </dd>
                  </div>
                )}
                {(
                  [
                    ["completed", num(u.jobs.completed)],
                    ["succeeded", num(u.jobs.succeeded)],
                    ["interrupted", num(u.jobs.interrupted)],
                    ["allocated", num(u.jobs.allocatedCpuMs / 1000) + " s"],
                    ["running", num(u.running)],
                    ["cleanupPending", num(u.cleanupPending)],
                    ["warnings", num(u.backupWarnings)],
                    ["backupFailedVolumes", num(u.backupErrors)],
                    ["admission", t(u.admissionPaused ? "no" : "yes")],
                  ] as const
                ).map(([k, v]) => (
                  <div className="row" key={k}>
                    <dt>{t(k)}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              {u.operator && (
                <Disclosure label={t("diagnostics")}>
                  <div className="stack">
                    <p>{t("diagnosticScope")}</p>
                    {(
                      [
                        "startupUs",
                        "overload",
                        "oldestChangeSeconds",
                        "writeWindowExpired",
                        "recoveryVolumes",
                        "invalidSnapshots",
                        "backupFreeBytes",
                        "backupFreeInodes",
                        "unavailableSlots",
                      ] as const
                    ).map((k) => {
                      const n = u.operator?.[k]
                      return n === undefined ? null : (
                        <div key={k} className="row">
                          {t(k)}
                          <strong>{num(n)}</strong>
                        </div>
                      )
                    })}
                    <pre>{JSON.stringify(u.operator, null, 2)}</pre>
                    <button
                      type="button"
                      onClick={() =>
                        download(
                          new Blob([JSON.stringify(u.operator, null, 2)], { type: "application/json" }),
                          "sandbox-diagnostics.json",
                        )
                      }
                    >
                      {t("diagnosticSave")}
                    </button>
                  </div>
                </Disclosure>
              )}
            </>
          )}
        </Result>
      </section>
    </>
  )
}
