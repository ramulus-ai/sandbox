// SPDX-License-Identifier: AGPL-3.0-only

import { isValidName, newKey, type RunView } from "@sandbox/sdk"
import { useContext, useEffect, useState } from "react"
import { z } from "zod/mini"
import { describe, download, useLocale } from "../../model/locale.tsx"
import { Copy, Disconnected, Loading, Modal, Status, useAction } from "../../ui/Controls.tsx"
import { NameField } from "../../ui/NameField.tsx"
import { page, type TeamRequest } from "./api.ts"

const text = z.string()
const id = text.check(z.regex(/^[a-zA-Z0-9_-]{1,128}$/))
const hash = text.check(z.regex(/^[a-f0-9]{64}$/))
const backup = z.object({
  backupId: id,
  volumeId: id,
  createdAt: text,
  sha256: hash,
  size: z.number(),
  format: z.literal("RSVOL001"),
  verified: z.literal(true),
  cutover: z.literal(false),
})
const inventory = z.extend(page(backup), {
  maxBytes: z.number(),
  targetId: z.optional(id),
  canCapture: z.boolean(),
  cutover: z.literal(false),
})
const attachment = z.object({ blob: z.instanceof(Blob), digest: hash })
const restored = z.object({
  restoredVolumeId: id,
  sha256: hash,
  operationId: id,
  targetId: id,
  backupId: id,
  verified: z.literal(true),
  cutover: z.literal(false),
})
type Backup = z.infer<typeof backup>
type Intent =
  { kind: "capture" } | { kind: "upload"; file: File } | { kind: "restore"; row: Backup; target: string }
export async function verifyCopy(blob: Blob, expected: string, size: number) {
  if (blob.size !== size || size > 16777216) throw { code: "checksumMismatch" }
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())
  const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")
  if (digest !== expected) throw { code: "checksumMismatch" }
}
export function Transfers({ ids, api }: { ids: string[]; api: TeamRequest }) {
  const { t } = useLocale()
  const [id, select] = useState(ids[0])
  if (!id || !ids.includes(id)) return <p>{t("noAssigned")}</p>
  return (
    <section className="stack">
      <h2>{t("transfer")}</h2>
      <p>{t("chooseBackup")}</p>
      <div className="inline">
        {ids.map((v) => (
          <button key={v} aria-pressed={v === id} type="button" onClick={() => select(v)}>
            {v}
          </button>
        ))}
      </div>
      <Vault key={id} id={id} api={api} />
    </section>
  )
}
function Vault({ id, api }: { id: string; api: TeamRequest }) {
  const { t, date, bytes } = useLocale()
  const [data, set] = useState<z.infer<typeof inventory>>()
  const [cursor, next] = useState("")
  const [rev, bump] = useState(0)
  const [issue, fail] = useState<unknown>()
  const [intent, open] = useState<Intent>()
  const [saved, show] = useState<z.infer<typeof restored>>()
  const { act, disabled, message } = useAction()
  const path = "transfers/" + encodeURIComponent(id)
  useEffect(() => {
    const ac = new AbortController()
    set(undefined)
    fail(undefined)
    void api(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""), inventory, {
      signal: ac.signal,
    })
      .then((value) => {
        if (!ac.signal.aborted) {
          if (value.items.some((v) => v.volumeId !== id)) throw { code: "forbidden" }
          set(value)
        }
      })
      .catch((error) => {
        if (!ac.signal.aborted) fail(error)
      })
    return () => ac.abort()
  }, [api, path, cursor, rev, id])
  const reload = () => {
    next("")
    bump((n) => n + 1)
  }
  if (issue)
    return (
      <div className="notice">
        <p role="alert">{describe(issue, t)}</p>
        <button type="button" onClick={reload}>
          {t("retry")}
        </button>
      </div>
    )
  if (!data) return <Loading />
  const max = Math.min(data.maxBytes, 16777216)
  return (
    <>
      <p>{t("transferSafe")}</p>
      <div className="card stack">
        <label>
          {t("uploadArchive")} · {bytes(max)}
          <input
            type="file"
            accept=".rsvol,application/octet-stream"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (file) open({ kind: "upload", file })
            }}
          />
        </label>
        {data.canCapture && (
          <button type="button" onClick={() => open({ kind: "capture" })}>
            {t("captureCopy")}
          </button>
        )}
      </div>
      {saved && (
        <div role="status" className="card stack">
          <strong>{t("verifiedCopy")}</strong>
          <code>
            {saved.targetId} · {saved.restoredVolumeId}
          </code>
          <code>{saved.sha256}</code>
          <code>{saved.operationId}</code>
        </div>
      )}
      {message}
      {data.items.length === 0 && <p>{t("empty")}</p>}
      {data.items.map((row) => (
        <div className="card stack" key={row.backupId}>
          <div className="row">
            <strong>{date(row.createdAt)}</strong>
            <small>{bytes(row.size)}</small>
          </div>
          <code>{row.backupId}</code>
          <code>{row.sha256}</code>
          <div className="inline">
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                void act(async () => {
                  const result = await api(path + "/" + row.backupId + "/export", attachment, {
                    body: {},
                    download: true,
                  })
                  if (result.digest !== row.sha256) throw { code: "checksumMismatch" }
                  await verifyCopy(result.blob, row.sha256, row.size)
                  download(result.blob, row.backupId + ".rsvol")
                })
              }
            >
              {t("download")}
            </button>
            {data.targetId && (
              <button
                type="button"
                onClick={() => {
                  if (data.targetId) open({ kind: "restore", row, target: data.targetId })
                }}
              >
                {t("restore")}
              </button>
            )}
          </div>
        </div>
      ))}
      <div className="inline">
        {cursor && (
          <button type="button" onClick={reload}>
            {t("firstPage")}
          </button>
        )}
        {data.nextCursor && (
          <button type="button" onClick={() => next(data.nextCursor ?? "")}>
            {t("next")}
          </button>
        )}
      </div>
      {intent && (
        <Wizard
          api={api}
          path={path}
          intent={intent}
          max={max}
          done={(result) => {
            show(result)
            open(undefined)
            reload()
          }}
          close={() => open(undefined)}
        />
      )}
    </>
  )
}
function Wizard({
  api,
  path,
  intent,
  max,
  done,
  close,
}: {
  api: TeamRequest
  path: string
  intent: Intent
  max: number
  done: (saved?: z.infer<typeof restored>) => void
  close: () => void
}) {
  const { t, bytes } = useLocale()
  const [name, change] = useState("")
  const [step, set] = useState(1)
  const [key, resetKey] = useState(newKey)
  const offline = useContext(Disconnected)
  const [pending, lock] = useState(false)
  const [issue, fail] = useState<unknown>()
  const invalid = intent.kind === "upload" && (!intent.file.size || intent.file.size > max)
  const uncertain = !!issue && typeof issue === "object" && "key" in issue
  async function commit() {
    if (pending || invalid || offline || (intent.kind === "restore" && !isValidName(name.trim()))) return
    lock(true)
    fail(undefined)
    try {
      if (intent.kind === "restore") {
        const result = await api(path + "/" + intent.row.backupId + "/restore", restored, {
          key,
          body: { targetId: intent.target, name: name.trim(), sha256: intent.row.sha256 },
        })
        if (
          result.targetId !== intent.target ||
          result.backupId !== intent.row.backupId ||
          result.sha256 !== intent.row.sha256
        )
          throw { code: "unknown_outcome", key }
        done(result)
      } else {
        if (intent.kind === "capture") await api(path + "/capture", backup, { body: {}, key })
        else await api(path, backup, { body: intent.file, method: "PUT", key })
        done()
      }
    } catch (error) {
      fail(error)
    } finally {
      lock(false)
    }
  }
  return (
    <Modal
      title={t(
        intent.kind === "restore"
          ? "restore"
          : intent.kind === "capture"
            ? "captureCopy"
            : "uploadArchive",
      )}
      close={close}
      step={step}
      locked={pending}
    >
      {intent.kind === "restore" ? (
        <>
          <code>{intent.row.backupId}</code>
          <code>{intent.row.sha256}</code>
          <strong>
            {t("copyTarget")} · {intent.target}
          </strong>
          {step === 2 ? <NameField name={name} change={change} /> : <span>{name}</span>}
        </>
      ) : intent.kind === "upload" ? (
        <code>
          {intent.file.name} · {bytes(intent.file.size)}
        </code>
      ) : (
        <code>{path}</code>
      )}
      {step === 2 && <p>{t("recoveryKey")}</p>}
      <p>{t("transferSafe")}</p>
      {invalid && <p role="alert">{t("sizeLimit")}</p>}
      {issue ? <p role="alert">{describe(issue, t)}</p> : null}
      {uncertain && (
        <>
          <code>{key}</code>
          <p>{t("verifyPending")}</p>
        </>
      )}
      <footer>
        {step > 1 && (
          <button
            type="button"
            disabled={pending || uncertain}
            onClick={() => {
              if (issue) {
                fail(undefined)
                resetKey(newKey())
              }
              set(step - 1)
            }}
          >
            {t("back")}
          </button>
        )}
        <button
          type="button"
          className="primary"
          disabled={
            pending ||
            offline ||
            invalid ||
            (step > 1 && intent.kind === "restore" && !isValidName(name.trim()))
          }
          onClick={() => (step < 3 ? set(step + 1) : void commit())}
        >
          {t(
            step < 3
              ? "next"
              : uncertain
                ? "reviewReceipt"
                : intent.kind === "restore"
                  ? "restore"
                  : "verifyArchive",
          )}
        </button>
      </footer>
    </Modal>
  )
}
export function Recovery({ run }: { run: RunView }) {
  const { t, date } = useLocale()
  const [open, show] = useState(false)
  return (
    <>
      <button type="button" onClick={() => show(true)}>
        {t("reconcile")}
      </button>
      {open && (
        <Modal title={t("reconcile")} close={() => show(false)}>
          <Status value={run.state} />
          <code>
            {run.runId} · {run.nodeId}
          </code>
          <code>{run.operationId}</code>
          <small>
            {date(run.startedAt)} – {date(run.deadline)}
          </small>
          <p>{t(run.cleanup ? "cleanup" : "cleanupPending")}</p>
          <p>{t("reconcileHelp")}</p>
          <Copy
            text={JSON.stringify({
              runId: run.runId,
              nodeId: run.nodeId,
              jobId: run.jobId,
              operationId: run.operationId,
              revision: run.revision,
            })}
          />
        </Modal>
      )}
    </>
  )
}
