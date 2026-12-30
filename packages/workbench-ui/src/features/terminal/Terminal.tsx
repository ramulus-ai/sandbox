// SPDX-License-Identifier: AGPL-3.0-only

import { type Job, terminalInputLimit } from "@sandbox/sdk"
import { useEffect, useId, useRef, useState } from "react"
import { useInfo } from "../../model/context.tsx"
import { describe, useLocale } from "../../model/locale.tsx"
import { lazy, Modal, Panel, plainKey, Segments, Tool } from "../../ui/Controls.tsx"
import { Log } from "../Jobs.tsx"
import { useLines } from "./useLines.ts"

const Tty = lazy(() => import("./Tty.tsx"))
export default function Terminal({ job }: { job: Job }) {
  const { t } = useLocale()
  const info = useInfo()
  const [mode, choose] = useState<"line" | "tty">("line")
  const [full, max] = useState(false)
  const running = job.state === "running"
  const tty = info.features.includes("pty") && info.runnerReady
  const line = info.features.includes("terminal")
  return (
    <section
      className={"terminal stack" + (full ? " full" : "")}
      onMouseDownCapture={(event) => {
        // Keep the keyboard and mobile navigation still until the click.
        // This also covers toolbar and follow buttons outside the input row.
        const active = document.activeElement
        if (
          event.button === 0 &&
          active instanceof HTMLTextAreaElement &&
          event.currentTarget.contains(active) &&
          !active.closest("dialog") &&
          event.target instanceof Element &&
          event.target.closest("button")
        )
          event.preventDefault()
      }}
    >
      <div className="row">
        {tty && line ? (
          <Segments
            label={t("terminal")}
            items={[
              ["line", t("line")],
              ["tty", t("tty")],
            ]}
            value={mode}
            onChange={choose}
          />
        ) : (
          <strong>{t(tty ? "tty" : "line")}</strong>
        )}
        <Tool
          label={t(full ? "leaveFull" : "fullscreen")}
          icon={full ? "contract" : "expand"}
          onClick={() => max(!full)}
        />
      </div>
      {tty && (mode === "tty" || !line) ? (
        <Panel>
          <Tty job={job} />
        </Panel>
      ) : line ? (
        <Lines id={job.id} running={running} />
      ) : (
        <p>{t("unavailable")}</p>
      )}
    </section>
  )
}

function Lines({ id, running }: { id: string; running: boolean }) {
  const { t } = useLocale()
  const line = useLines(id, running)
  const { draft, text, finished, started, receipt, checking, sending, error, issue } = line
  const [paste, confirm] = useState(false)
  const [discard, ask] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const warning = useId()
  const input = draft ? draft + "\n" : ""
  const bytes = new TextEncoder().encode(input).length
  const long = bytes > terminalInputLimit
  const locked = line.locked || long || (started && !draft)
  function send() {
    if (locked) return
    confirm(false)
    void line.send(input)
  }
  return (
    <>
      <Log text={text} waiting={started && !finished && !issue} />
      {text && <ReadTail text={text} />}
      {finished ? (
        <>
          <small>{t("closed")}</small>
          {draft && <textarea rows={2} readOnly aria-label={t("input")} value={draft} />}
        </>
      ) : (
        <div className="stack composer">
          {issue && !receipt && (
            <button type="button" disabled={line.offline || sending} onClick={line.retry}>
              {t("reconnect")}
            </button>
          )}
          {long && (
            <small role="alert" id={warning}>
              {t("inputLimit")} {t("inputOver", { count: bytes - terminalInputLimit })}
            </small>
          )}
          {line.queued && !issue && !receipt && <small role="status">{t("queued")}</small>}
          {sending && <small role="status">{t("inputSending")}</small>}
          {receipt && (
            <div className="inline input-receipt">
              {checking && !line.offline ? (
                <small role="status">{t("inputChecking")}</small>
              ) : (
                <>
                  <small role="alert">{t("inputLost")}</small>
                  {!line.offline && (
                    <button type="button" onClick={line.retry}>
                      {t("review")}
                    </button>
                  )}
                  <button type="button" onClick={() => ask(true)}>
                    {t("inputContinue")}
                  </button>
                </>
              )}
            </div>
          )}
          {error ? (
            <small role="alert">{error === "rejected" ? t("inputRejected") : describe(error, t)}</small>
          ) : null}
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              if (locked) return
              if (/[\r\n]/.test(draft)) confirm(true)
              else send()
            }}
          >
            <textarea
              ref={field}
              rows={1}
              readOnly={sending || !!receipt}
              aria-label={t("input")}
              aria-describedby={long ? warning : undefined}
              aria-invalid={long}
              value={draft}
              placeholder={t("inputPlaceholder")}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              enterKeyHint="send"
              onChange={(e) => line.edit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && plainKey(e.nativeEvent)) {
                  e.preventDefault()
                  if (!e.repeat) e.currentTarget.form?.requestSubmit()
                }
                if (e.key === "Escape" && plainKey(e.nativeEvent)) {
                  e.preventDefault()
                  e.currentTarget.blur()
                }
              }}
            />
            <button type="submit" disabled={locked} className="primary">
              {t(draft || started ? "write" : "attach")}
            </button>
            <Tool
              label={t("inputDone")}
              icon="keyboard"
              className="circle end-input"
              onClick={(event) => {
                field.current?.blur()
                event.currentTarget.blur()
              }}
            />
          </form>
          {paste && (
            <Modal title={t("paste")} close={() => confirm(false)}>
              <pre>{draft}</pre>
              <button type="button" disabled={locked} onClick={send}>
                {t("write")}
              </button>
            </Modal>
          )}
          {discard && receipt && (
            <Modal title={t("inputContinue")} close={() => ask(false)}>
              <p>{t("inputDismiss")}</p>
              <button
                type="button"
                disabled={checking && !line.offline}
                onClick={() => {
                  line.dismiss()
                  ask(false)
                }}
              >
                {t("inputContinue")}
              </button>
            </Modal>
          )}
        </div>
      )}
    </>
  )
}

// Announce only the requested excerpt. Streaming output must never change a
// live region or interrupt the screen reader on every frame.
function ReadTail({ text }: { text: string }) {
  const { t } = useLocale()
  const [excerpt, read] = useState<string>()
  const frame = useRef(0)
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  return (
    <div className="read-tail">
      <button
        type="button"
        onClick={() => {
          cancelAnimationFrame(frame.current)
          read("")
          const tail = Array.from(text.slice(-1024).trimEnd().split("\n").slice(-4).join("\n"))
            .slice(-400)
            .join("")
          frame.current = requestAnimationFrame(() => read(tail))
        }}
      >
        {t("readTail")}
      </button>
      {excerpt !== undefined && (
        <span className="sr-only" role="status" aria-atomic="true">
          {excerpt}
        </span>
      )}
    </div>
  )
}
