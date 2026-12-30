// SPDX-License-Identifier: AGPL-3.0-only

import { APIError, type Receipt, TerminalDecoder, Unconfirmed } from "@sandbox/sdk"
import { useCallback, useEffect, useRef, useState } from "react"
import { useSession, useUI } from "../../model/context.tsx"
import { useLocale } from "../../model/locale.tsx"
import type { LineSession } from "../../model/session.ts"

function terminalEnded(error: unknown) {
  return (
    error instanceof APIError &&
    error.status === 409 &&
    (error.code === "finished" || error.code === "shell_closed")
  )
}

const accepted = {
  started: true,
  sending: false,
  queued: true,
  draft: "",
  error: undefined,
  unresolved: undefined,
}

export function useLines(id: string, running: boolean) {
  const { client, store, active, forget, identity } = useSession()
  const offline = useUI((s) => s.offline)
  const [initial] = useState<LineSession>(() => ({
    decoder: new TerminalDecoder(),
    text: "",
    started: false,
  }))
  const line = useUI((s) => s.lines.get(id)) ?? initial
  const { decoder, started = true, text, draft = "", sending = false } = line
  const finished = line.closed || !running
  const { t } = useLocale()
  const gap = useRef(t("gap"))
  gap.current = t("gap")
  const [issue, fail] = useState(false)
  const [attempt, restart] = useState(0)
  const [checking, check] = useState(false)

  // Route changes may unmount the view while an input is in flight. Keep the
  // lock, draft and decoder together. No command text enters tab storage.
  const update = useCallback(
    (change: Partial<LineSession>) => {
      if (!active()) return
      store.setState((state) => {
        const lines = new Map(state.lines)
        const previous = lines.get(id) ?? initial
        lines.delete(id)
        lines.set(id, { ...previous, ...change })
        for (const [key, item] of lines) {
          if (lines.size <= 8) break
          if (!item.sending && !item.draft && key !== id) lines.delete(key)
        }
        return { lines }
      })
    },
    [active, id, initial, store],
  )
  const close = useCallback(() => {
    update({ closed: true, sending: false, queued: false })
    client.invalidate(["job", id])
  }, [client, id, update])

  // The tab can be refreshed with only a scoped receipt left. Check the
  // original operation without ever reissuing an input, even an empty one.
  const persisted = useUI((s) =>
    s.receipts.find((r) => r.kind === "terminal" && r.action === "job.input" && r.resourceId === id),
  )
  const reference = line.unresolved ?? persisted
  const receipt = !sending && reference?.key !== line.dismissed ? reference : undefined
  useEffect(() => {
    if (!receipt || offline) return
    const ac = new AbortController()
    check(true)
    void client
      .recover(receipt, { signal: ac.signal, timeoutMs: 3300 })
      .then((op) => {
        if (
          ac.signal.aborted ||
          !active() ||
          !op ||
          op.resourceId !== id ||
          op.action !== "job.input" ||
          (receipt.id && receipt.id !== op.id)
        )
          return
        if (op.state === "succeeded") update(accepted)
        else if (op.state === "failed") {
          update({ unresolved: undefined, queued: false, error: "rejected" })
          if (op.error === "finished" || op.error === "shell_closed") close()
        } else return
        forget(receipt.key)
        client.invalidate("operations")
      })
      .catch(() => {
        // A failed lookup says nothing about the original write.
      })
      .finally(() => {
        if (!ac.signal.aborted) check(false)
      })
    return () => ac.abort()
  }, [active, attempt, client, close, forget, id, offline, receipt, update])

  useEffect(() => {
    if (!started || finished || offline) return
    const ac = new AbortController()
    let timer: number | undefined
    let frame = 0
    const read = async () => {
      if (document.hidden) {
        timer = window.setTimeout(read, 1500)
        return
      }
      try {
        const item = await client.terminal(id, decoder.cursor, { signal: ac.signal })
        if (ac.signal.aborted) return
        const data = (item.truncated ? "\n— " + gap.current + " —\n" : "") + decoder.append(item)
        // Commit output with the cursor, before an unmount can cancel the frame.
        if (data || item.closed) {
          const previous = store.getState().lines.get(id)?.text ?? ""
          update({ text: (previous + data).slice(-262144), closed: item.closed })
        }
        fail(false)
        if (!item.closed)
          frame = requestAnimationFrame(() => {
            timer = window.setTimeout(read, data ? 175 : 650)
          })
      } catch (error) {
        if (ac.signal.aborted) return
        if (terminalEnded(error)) close()
        else fail(true)
      }
    }
    void read()
    return () => {
      ac.abort()
      clearTimeout(timer)
      cancelAnimationFrame(frame)
    }
  }, [attempt, client, close, decoder, finished, id, offline, started, store, update])

  const locked = finished || offline || issue || sending || !!receipt
  async function send(input: string) {
    if (locked || store.getState().lines.get(id)?.sending) return
    update({ sending: true, queued: false, error: undefined })
    try {
      await client.writeTerminal(id, input)
      update(accepted)
    } catch (error) {
      if (!active()) return
      if (terminalEnded(error)) return close()
      if (error instanceof Unconfirmed) {
        const unresolved: Receipt = store.getState().receipts.find((r) => r.key === error.key) ?? {
          kind: "terminal",
          action: "job.input",
          resourceId: id,
          key: error.key,
          origin: client.origin,
          credentialId: identity.credentialId,
          ...(error.operationId ? { id: error.operationId } : {}),
        }
        update({ sending: false, unresolved })
      } else update({ sending: false, error })
    }
  }
  return {
    draft,
    text,
    started,
    finished,
    issue,
    locked,
    offline,
    sending,
    checking,
    receipt,
    error: line.error,
    queued: line.queued,
    send,
    edit: (draft: string) => update({ draft, queued: false, error: undefined }),
    dismiss: () => {
      if (receipt) update({ dismissed: receipt.key, unresolved: undefined, draft: "", queued: false })
    },
    retry: () => restart((x) => x + 1),
  }
}
