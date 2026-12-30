// SPDX-License-Identifier: AGPL-3.0-only

import { isValidName, type JobIntent, minMemoryMB, parseCommand } from "@sandbox/sdk"
import { type FormEvent, useEffect, useState } from "react"
import { Result, useDialog, useInfo, useSession, useUI, useVolumes } from "../model/context.tsx"
import { useLocale } from "../model/locale.tsx"
import type { Dialog, Intent } from "../model/session.ts"
import { jobLink, workspace } from "../shell/routes.ts"
import {
  Choice,
  Disclosure,
  isComposing,
  lazy,
  Modal,
  plainKey,
  Segments,
  useAction,
} from "../ui/Controls.tsx"
import { NameField } from "../ui/NameField.tsx"

const Grant = lazy(() => import("./Grant.tsx"))
export function Dialogs({ dialog }: { dialog: Dialog }) {
  const open = useDialog()
  const close = () => open()
  if (dialog.kind === "run") return <Run key="run" intent={dialog.intent} />
  if (dialog.kind === "search") return <Search close={close} />
  if (dialog.kind === "grant") return <Grant close={close} />
  if (dialog.kind === "external" || dialog.kind === "import")
    return <Restore close={close} mode={dialog.kind} />
  return <Create sample={dialog.kind === "sample"} />
}
function Search({ close }: { close: () => void }) {
  const { t } = useLocale()
  const volumes = useVolumes()
  const [text, set] = useState("")
  return (
    <Modal title={t("command")} close={close}>
      <input
        type="search"
        aria-label={t("search")}
        value={text}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || !plainKey(e.nativeEvent)) return
          e.preventDefault()
          if (text) set("")
          else close()
        }}
        onChange={(e) => set(e.target.value)}
      />
      <Result query={volumes}>
        {(vs) => (
          <>
            {[
              ...vs.map((v) => [v.name, workspace(v.id)] as const),
              ...(["jobs", "backups", "activity", "settings"] as const).map(
                (k) => [t(k), "#/" + k] as const,
              ),
            ]
              .filter(([name]) => name.toLowerCase().includes(text.toLowerCase()))
              .map(([name, href]) => (
                <a key={href} href={href} className="item" onClick={close}>
                  {name}
                </a>
              ))}
          </>
        )}
      </Result>
    </Modal>
  )
}
function Create({ sample }: { sample: boolean }) {
  const { t } = useLocale()
  const open = useDialog()
  const [name, set] = useState("")
  const [keep, choose] = useState(true)
  const [review, next] = useState(false)
  const { client, active } = useSession()
  const { message, act, disabled, pending } = useAction()
  if (review)
    return (
      <Run
        intent={{ sample: true }}
        createName={keep ? name.trim() : undefined}
        back={() => next(false)}
      />
    )
  return (
    <Modal title={t(sample ? "sample" : "new")} close={() => open()} locked={pending} step={1}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (keep && !isValidName(name.trim())) return
          if (sample) {
            next(true)
            return
          }
          if (!keep) {
            open({ kind: "run", intent: {} })
            return
          }
          void act(async () => {
            const volume = await client.create(name.trim())
            if (active()) {
              location.hash = workspace(volume.id)
              open()
            }
          })
        }}
      >
        <Choice
          icon="files"
          title={t("keep")}
          hint={t("keepTip")}
          selected={keep}
          onClick={() => choose(true)}
        />
        <Choice
          icon="jobs"
          title={t("temporary")}
          hint={t("temporaryTip")}
          selected={!keep}
          onClick={() => choose(false)}
        />
        {keep && <NameField name={name} change={set} />}
        {message}
        <button
          type="submit"
          className="primary"
          disabled={disabled || (keep && !isValidName(name.trim()))}
        >
          {t(pending ? "pending" : sample || !keep ? "next" : "create")}
        </button>
      </form>
    </Modal>
  )
}
function sampleCommand(persistent: boolean) {
  return persistent
    ? "set -C; printf '%s\\n' 'Hello, Sandbox!' > greeting.txt && cat greeting.txt"
    : "printf '%s\\n' 'Hello, Sandbox!'"
}
function quote(args: readonly string[]) {
  return args.map((x) => "'" + x.replaceAll("'", "'\\''") + "'").join(" ")
}
function Run({
  intent,
  createName,
  back,
}: {
  intent: Intent
  createName?: string | undefined
  back?: () => void
}) {
  const { client, store, active } = useSession()
  const info = useInfo()
  const open = useDialog()
  const { t, bytes } = useLocale()
  const { limits } = info
  const volumes = useVolumes()
  const [id, setId] = useState(intent.volumeId ?? info.volumeId ?? "")
  const [mode, change] = useState<"literal" | "shell" | "template">(intent.sample ? "shell" : "literal")
  const [line, set] = useState(
    intent.again
      ? quote(intent.again.command)
      : intent.sample
        ? sampleCommand(!!id || !!createName)
        : "",
  )
  const [cpus, cpu] = useState(String(intent.again?.cpus ?? 1))
  const [memory, mem] = useState(String(intent.again?.memoryMB ?? Math.min(256, limits.memoryMB)))
  const [timeout, time] = useState(
    String(intent.again?.timeoutSeconds ?? Math.min(60, limits.timeoutSeconds)),
  )
  type Catalog = Awaited<ReturnType<typeof client.templates>>
  const [catalog, setCatalog] = useState<Catalog>([])
  const [selected, choose] = useState<Catalog[number]>()
  const enabled = info.features.includes("templates")
  const fetchEnabled = info.features.includes("template-fetch")
  const revisions = info.features.includes("file-revisions")
  const templates = enabled
    ? catalog.filter(
        (item) =>
          (!item.volumeIds || item.volumeIds.includes(id)) &&
          (!item.inputSHA256 || (fetchEnabled && !!item.inputBytes)),
      )
    : []
  // Losing access must not transfer a prior approval to a different row.
  const template = selected && templates.includes(selected) ? selected : undefined
  useEffect(() => {
    if (!enabled || (!fetchEnabled && selected?.inputSHA256)) choose(undefined)
  }, [enabled, fetchEnabled, selected])
  const { act, message, disabled, pending } = useAction()
  const draft = useUI((s) => s.draft)
  const dirty = draft?.volumeId === id && draft.text !== draft.original
  const [use, useVersion] = useState<"saveRun" | "useServer" | undefined>()
  const settings = { cpus: Number(cpus), memoryMB: Number(memory), timeoutSeconds: Number(timeout) }
  let argv: string[] = []
  try {
    argv = mode === "shell" ? ["sh", "-c", line] : parseCommand(line)
  } catch {
    /* invalid */
  }
  const target = volumes.data?.find((v) => v.id === id)
  const canRun =
    info.runnerReady &&
    (!id || (!!target && ["ready", "stopped"].includes(target.state))) &&
    (!dirty || use === "useServer" || (use === "saveRun" && revisions)) &&
    (mode === "template" ? !!template : !!argv.length && !!line.trim())
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!canRun) return
    void act(async () => {
      let volumeId = id
      if (createName && !id) {
        const created = await client.create(createName)
        if (!active()) return
        volumeId = created.id
        setId(created.id)
        location.hash = workspace(created.id)
      }
      if (dirty && use === "saveRun") {
        await client.writeFile(id, draft.path, new Blob([draft.text]), draft.etag)
        store.setState({ draft: undefined })
      }
      const request: JobIntent = { command: argv, ...settings, ...(volumeId ? { volumeId } : {}) }
      const job =
        mode === "template" && template
          ? await client.runTemplate({
              ...settings,
              templateId: template.id,
              version: template.version,
              ...(template.inputSHA256 ? { inputSHA256: template.inputSHA256 } : {}),
              volumeId,
            })
          : await client.run(request)
      if (!active()) return
      if (mode !== "template")
        store.setState((s) => ({
          history: new Map([...s.history, [job.id, request] as const].slice(-100)),
        }))
      open()
      location.hash = jobLink(job.id)
      void (
        info.volumeId ? client.volume(info.volumeId, { force: true }) : client.volumes({ force: true })
      ).catch(() => {})
      void client.jobs({ force: true }).catch(() => {})
    })
  }
  return (
    <Modal title={t("run")} close={() => open()} locked={pending} {...(back ? { step: 3 } : {})}>
      <form
        className="stack run-form"
        onSubmit={submit}
        onKeyDown={(e) => {
          if (
            e.key === "Enter" &&
            !e.defaultPrevented &&
            !isComposing(e.nativeEvent) &&
            !e.altKey &&
            !e.shiftKey &&
            e.metaKey !== e.ctrlKey
          ) {
            e.preventDefault()
            if (!e.repeat) e.currentTarget.requestSubmit()
          }
        }}
      >
        <strong>{createName ?? target?.name ?? (id || t("temporary"))}</strong>
        {createName && id && <p>{t("newReady")}</p>}
        <Segments
          label={t("command")}
          items={[
            ["literal", t("literal")],
            ["shell", t("shell")],
            ...(id && enabled ? [["template", t("template")] as const] : []),
          ]}
          value={mode}
          onChange={(m) => {
            change(m)
            if (m === "template") {
              choose(undefined)
              setCatalog([])
              void act(async () => {
                const items = (await client.templates({ force: true })).filter(
                  (item) => !item.volumeIds || item.volumeIds.includes(id),
                )
                setCatalog(items)
                if (items[0] && !items[0].inputSHA256) choose(items[0])
              })
            }
          }}
        />
        {mode === "template" ? (
          !templates.length && !pending && !message ? (
            <p>{t("noTemplate")}</p>
          ) : (
            templates.map((v) => (
              <Choice
                key={v.id + "@" + v.version}
                title={v.name}
                hint={
                  v.packageManager +
                  " · " +
                  v.version +
                  (v.inputSHA256 && v.inputBytes
                    ? " · " + t("templateInput", { size: bytes(v.inputBytes) })
                    : "")
                }
                icon="jobs"
                selected={template === v}
                onClick={() => choose(v)}
              />
            ))
          )
        ) : (
          <>
            {intent.sample && (id || createName) && <p>{t("sampleTip")}</p>}
            <textarea
              spellCheck={false}
              rows={3}
              value={line}
              aria-label={t(mode)}
              aria-keyshortcuts="Control+Enter Meta+Enter"
              onChange={(e) => set(e.target.value)}
            />
            {line && (
              <div>
                <small>{t("arguments")}</small>
                <pre>{argv.length ? JSON.stringify(argv) : t("invalidCommand")}</pre>
              </div>
            )}
          </>
        )}
        <Disclosure label={t("limits") + " · " + cpus + " CPU · " + memory + " MiB · " + timeout + " s"}>
          <div className="fields">
            {(
              [
                ["cpus", cpus, cpu, 1, limits.cpus],
                ["memory", memory, mem, minMemoryMB, limits.memoryMB],
                ["timeout", timeout, time, 1, limits.timeoutSeconds],
              ] as const
            ).map(([k, value, update, min, max]) => (
              <label key={k}>
                {t(k)}
                <input
                  type="number"
                  required
                  min={min}
                  max={max}
                  value={value}
                  onChange={(e) => update(e.target.value)}
                />
                <small>{t("maximum", { n: max })}</small>
              </label>
            ))}
          </div>
        </Disclosure>
        {dirty && (
          <>
            <p>
              {t("unsaved")} · {draft.path}
            </p>
            <div className="inline">
              {(["saveRun", "useServer"] as const).map((v) => (
                <button
                  type="button"
                  key={v}
                  disabled={v === "saveRun" && !revisions}
                  aria-pressed={use === v}
                  onClick={() => useVersion(v)}
                >
                  {t(v)}
                </button>
              ))}
            </div>
          </>
        )}
        {!info.runnerReady && <p role="alert">{t("runner_unavailable")}</p>}
        {message}
        <footer>
          {back && !id && (
            <button type="button" disabled={pending} onClick={back}>
              {t("back")}
            </button>
          )}
          <button type="submit" disabled={!canRun || disabled} className="primary">
            {t(pending ? "pending" : createName && !id ? "createRun" : "launch")}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
export function Restore({
  close,
  mode,
  source = "",
  at,
}: {
  close: () => void
  mode: "import" | "external" | "restore"
  source?: string
  at?: string
}) {
  const { t, date } = useLocale()
  const { client, active } = useSession()
  const [id, enter] = useState(source)
  const [file, upload] = useState<File>()
  const [name, set] = useState("")
  const [step, next] = useState(source ? 2 : 1)
  const { disabled, message, pending, act } = useAction()
  return (
    <Modal title={t(mode)} close={close} locked={pending} step={step}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (step >= 2 && !isValidName(name.trim())) return
          if (step < 3) {
            next(step + 1)
            return
          }
          void act(async () => {
            const v = file
              ? await client.importVolume(name.trim(), file)
              : await client.restore(id.trim(), name.trim())
            if (active()) {
              close()
              location.hash = workspace(v.id)
            }
          })
        }}
      >
        {step === 1 &&
          (mode === "import" ? (
            <label>
              {t("archive")}
              <input type="file" required onChange={(e) => upload(e.target.files?.[0])} />
            </label>
          ) : (
            <label>
              {t("snapshotId")}
              <input required value={id} onChange={(e) => enter(e.target.value)} />
            </label>
          ))}
        {step === 2 && <NameField name={name} change={set} />}
        {step === 3 && (
          <>
            <strong>{name}</strong>
            <code>{file?.name ?? id}</code>
            <p>{at && date(at)}</p>
            <p>{t("originalSafe")}</p>
          </>
        )}
        {mode === "import" && <p>{t("recoveryKey")}</p>}
        {message}
        <footer>
          {step > (source ? 2 : 1) && (
            <button type="button" disabled={pending} onClick={() => next(step - 1)}>
              {t("back")}
            </button>
          )}
          <button
            type="submit"
            className="primary"
            disabled={
              disabled || (step === 1 && !file && !id.trim()) || (step >= 2 && !isValidName(name.trim()))
            }
          >
            {t(pending ? "pending" : step < 3 ? "next" : mode === "import" ? "import" : "restore")}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
