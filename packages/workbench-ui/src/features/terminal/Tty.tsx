// SPDX-License-Identifier: AGPL-3.0-only

import { APIError, type Job, type PtySession, terminalInputLimit } from "@sandbox/sdk"
import { FitAddon } from "@xterm/addon-fit"
import { SearchAddon } from "@xterm/addon-search"
import { Unicode11Addon } from "@xterm/addon-unicode11"
import { Terminal } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useSession } from "../../model/context.tsx"
import { describe, useLocale } from "../../model/locale.tsx"
import { Disconnected, Modal, plainKey, Tool } from "../../ui/Controls.tsx"

type Attachment = {
  controller: AbortController
  session?: PtySession
  pending: number
  reviewing: boolean
}

const encoder = new TextEncoder()

// Read the active buffer only on request. Preserve soft wraps without streaming
// every character to a live region or maintaining a second transcript.
function output(em: Terminal) {
  const buffer = em.buffer.active
  const text: string[] = []
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i)
    if (!line) continue
    if (i && !line.isWrapped) text.push("\n")
    text.push(line.translateToString(i + 1 === buffer.length || !buffer.getLine(i + 1)?.isWrapped))
  }
  return text.join("").trimEnd()
}

function preview(value: string) {
  // xterm normalizes line feeds to CR and may wrap the paste for the shell.
  const text = value.startsWith("\x1b[200~") && value.endsWith("\x1b[201~") ? value.slice(6, -6) : value
  return text.replace(/\r\n?/g, "\n")
}

export default function Tty({ job }: { job: Job }) {
  const { client, identity } = useSession()
  return <Console key={JSON.stringify([client.origin, identity.credentialId, job.id])} job={job} />
}

function Console({ job }: { job: Job }) {
  const { client } = useSession()
  const { t, theme } = useLocale()
  const offline = useContext(Disconnected)
  const running = job.state === "running"
  const host = useRef<HTMLDivElement>(null)
  const action = useRef<HTMLButtonElement>(null)
  const current = useRef<Attachment | undefined>(undefined)
  const search = useRef<SearchAddon | undefined>(undefined)
  const terminal = useRef<Terminal | undefined>(undefined)
  const cursor = useRef<number | Promise<number>>(0)
  const [issue, fail] = useState<unknown>()
  const [unconfirmed, uncertain] = useState(false)
  const [state, set] = useState<"attach" | "pending" | "connected" | "reconnect" | "closed">("attach")
  const [paste, ask] = useState<{ owner: Attachment; value: string }>()
  const [tooLong, limit] = useState(false)
  const [snapshot, show] = useState<string>()
  const [truncated, gap] = useState(false)
  const [term, query] = useState("")
  useLayoutEffect(() => {
    const node = host.current
    if (!node) return
    const emulator = new Terminal({
      allowProposedApi: true,
      fontSize: 14,
      scrollback: 3000,
      disableStdin: true,
    })
    const fit = new FitAddon()
    const find = new SearchAddon()
    emulator.loadAddon(fit)
    emulator.loadAddon(find)
    emulator.loadAddon(new Unicode11Addon())
    emulator.unicode.activeVersion = "11"
    search.current = find
    terminal.current = emulator
    emulator.open(node)
    // Enter through the Input button. Keep Tab completion in the shell and
    // let Shift+Tab return to the toolbar without trapping focus.
    if (emulator.textarea) emulator.textarea.tabIndex = -1
    emulator.attachCustomKeyEventHandler(
      (event) => !emulator.options.disableStdin && (event.key !== "Tab" || plainKey(event)),
    )
    let frame = 0
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (terminal.current !== emulator || !node.clientWidth || !node.clientHeight) return
        const size = fit.proposeDimensions()
        // Keep the emulator and the v1 guest within the same dimension limits.
        if (size?.cols && size.rows) emulator.resize(Math.min(size.cols, 500), Math.min(size.rows, 500))
      })
    })
    ro.observe(node)
    return () => {
      current.current?.controller.abort()
      current.current = undefined
      ro.disconnect()
      cancelAnimationFrame(frame)
      emulator.dispose()
      terminal.current = undefined
      search.current = undefined
    }
  }, [])
  useLayoutEffect(() => {
    terminal.current?.textarea?.setAttribute("aria-label", `${t("tty")} — ${t("input")}`)
  }, [t])
  useEffect(() => {
    const node = host.current
    if (!node) return
    const update = () => {
      const style = getComputedStyle(node)
      if (terminal.current)
        terminal.current.options.theme = {
          background: style.backgroundColor,
          foreground: style.color,
          cursor: style.color,
        }
    }
    update()
    const media = matchMedia("(prefers-color-scheme:dark)")
    media.addEventListener("change", update)
    return () => media.removeEventListener("change", update)
  }, [theme])
  const stop = useCallback((next: "reconnect" | "closed") => {
    const owner = current.current
    current.current = undefined
    const em = terminal.current
    if (em) {
      em.options.disableStdin = true
      if (em.textarea) em.textarea.value = ""
    }
    if (owner?.pending) uncertain(true)
    owner?.controller.abort()
    ask(undefined)
    limit(false)
    set(next)
  }, [])
  useLayoutEffect(() => {
    if (!running) stop("closed")
    else if (offline && current.current) stop("reconnect")
  }, [offline, running, stop])
  useLayoutEffect(() => {
    // A closing paste dialog may have restored focus to the old input.
    const em = terminal.current
    if (!em || document.activeElement !== em.textarea) return
    if (state === "reconnect" || state === "closed") {
      em.blur()
      if (state === "reconnect") action.current?.focus({ preventScroll: true })
    }
  }, [state])

  function failed(owner: Attachment, error: unknown) {
    if (owner !== current.current) return
    const ended =
      error instanceof APIError &&
      error.status === 409 &&
      (error.code === "finished" || error.code === "pty_closed")
    const denied = error instanceof APIError && [401, 403, 404].includes(error.status)
    stop(ended || denied ? "closed" : "reconnect")
    if (ended || denied) client.invalidate(["job", job.id])
    if (!ended) fail(error)
  }

  function send(owner: Attachment | undefined, value: string) {
    if (!owner?.session || owner !== current.current || owner.reviewing || !value) return
    owner.pending++
    void owner.session.input(value).then(
      () => owner.pending--,
      (error) => failed(owner, error),
    )
  }

  function input(owner: Attachment, value: string) {
    if (owner !== current.current || owner.reviewing) return
    if (value.length > terminalInputLimit || encoder.encode(value).length > terminalInputLimit) {
      limit(true)
      return
    }
    limit(false)
    if (value.length > 1 && /[\n\r]/.test(value)) {
      owner.reviewing = true
      ask({ owner, value })
    } else send(owner, value)
  }

  async function attach() {
    const em = terminal.current
    if (!em || current.current || !running || offline || state === "closed") return
    const owner: Attachment = { controller: new AbortController(), pending: 0, reviewing: false }
    const { signal } = owner.controller
    current.current = owner
    set("pending")
    fail(undefined)
    try {
      // Detaching cancels the stream, but xterm may still be applying its last
      // frame. Reuse that buffer only after its byte cursor is known.
      const from = await cursor.current
      if (signal.aborted) return
      if (state === "reconnect") {
        const latest = await client.job(job.id, { force: true, signal })
        if (signal.aborted) return
        if (latest.state !== "running") return stop("closed")
      }
      const { cols, rows } = em
      const pty = await client.openPty(job.id, {
        cols,
        rows,
        signal,
        cursor: from,
        onData: async (bytes, frame) => {
          if (signal.aborted) return
          if (frame.truncated) {
            owner.reviewing = false
            ask(undefined)
            em.reset()
            // xterm 6 reset leaves the streaming decoder and parser intact.
            // A local CAN byte discards incomplete UTF-8 and escape sequences.
            em.write(Uint8Array.of(0x18))
            gap(true)
          }
          cursor.current = new Promise<number>((resolve) => em.write(bytes, () => resolve(frame.cursor)))
          await cursor.current
        },
      })
      if (signal.aborted) {
        pty.close()
        return
      }
      owner.session = pty
      const data = em.onData((value) => input(owner, value))
      // The ticket already applied its size. Keep just the latest change while
      // a resize is in flight so dragging cannot fill the shared control queue.
      let sent = { cols, rows }
      let resizing = false
      const resize = async () => {
        if (resizing) return
        resizing = true
        try {
          while (!signal.aborted && (sent.cols !== em.cols || sent.rows !== em.rows)) {
            sent = { cols: em.cols, rows: em.rows }
            await pty.resize(sent.cols, sent.rows)
          }
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof APIError && error.status === 429) fail(error)
          else failed(owner, error)
        } finally {
          resizing = false
        }
      }
      const sizes = em.onResize(resize)
      signal.addEventListener(
        "abort",
        () => {
          data.dispose()
          sizes.dispose()
          pty.close()
        },
        { once: true },
      )
      void resize()
      em.options.disableStdin = false
      if (document.activeElement === action.current || document.activeElement === document.body)
        em.focus()
      uncertain(false)
      set("connected")
      const end = await pty.closed
      if (!signal.aborted) stop(["detached", "resync"].includes(end.reason) ? "reconnect" : "closed")
    } catch (error) {
      failed(owner, error)
    }
  }

  function review(confirm: boolean) {
    if (!paste || paste.owner !== current.current || !paste.owner.reviewing) return
    paste.owner.reviewing = false
    ask(undefined)
    if (confirm) send(paste.owner, paste.value)
  }

  const connected = state === "connected" && running && !offline
  const status = offline ? "disconnected" : state === "pending" ? "loading" : state
  return (
    <section className="stack pty-console" aria-label={t("tty")}>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {status !== "attach" && `${t("tty")} — ${t(status)}`}
      </span>
      <div className="inline pty-tools">
        <input
          className="grow"
          type="search"
          aria-label={t("search")}
          placeholder={t("search")}
          value={term}
          onChange={(e) => query(e.target.value)}
          onKeyDown={(e) => {
            if (term && e.key === "Enter" && plainKey(e.nativeEvent)) {
              e.preventDefault()
              search.current?.findNext(term)
            }
          }}
        />
        <button type="button" disabled={!term} onClick={() => search.current?.findNext(term)}>
          {t("search")}
        </button>
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => terminal.current && show(output(terminal.current))}
        >
          {t("output")}
        </button>
        <button
          type="button"
          ref={action}
          disabled={!running || offline || state === "closed"}
          onClick={connected || state === "pending" ? () => stop("reconnect") : attach}
        >
          {t(state === "connected" ? "detach" : state === "pending" ? "cancel" : state)}
        </button>
      </div>
      {issue ? <p role="alert">{describe(issue, t)}</p> : null}
      {unconfirmed && <p role="alert">{t("inputLost")}</p>}
      {tooLong && <p role="alert">{t("inputLimit")}</p>}
      {truncated && <p role="alert">{t("gap")}</p>}
      <div ref={host} className="tty" dir="ltr" />
      <div className="inline pty-keys">
        <button type="button" disabled={!connected} onClick={() => terminal.current?.focus()}>
          {t("input")}
        </button>
        {["Ctrl+C", "Ctrl+D", "Esc"].map((name, i) => (
          <button
            type="button"
            disabled={!connected}
            key={name}
            onClick={() => send(current.current, String.fromCharCode([3, 4, 27][i] ?? 27))}
          >
            {name}
          </button>
        ))}
        <Tool
          label={t("inputDone")}
          icon="keyboard"
          className="circle end-input"
          disabled={!connected}
          onClick={() => terminal.current?.blur()}
        />
      </div>
      {snapshot !== undefined && (
        <Modal title={t("output")} close={() => show(undefined)}>
          <textarea
            dir="ltr"
            rows={12}
            readOnly
            aria-label={t("output")}
            value={snapshot || t("noOutput")}
          />
        </Modal>
      )}
      {connected && paste && (
        <Modal title={t("paste")} close={() => review(false)}>
          <pre dir="ltr">{preview(paste.value)}</pre>
          <button type="button" onClick={() => review(true)}>
            {t("write")}
          </button>
        </Modal>
      )}
    </section>
  )
}
