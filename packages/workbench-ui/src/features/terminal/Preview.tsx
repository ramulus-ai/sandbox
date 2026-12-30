// SPDX-License-Identifier: AGPL-3.0-only
import type { Key } from "@sandbox/i18n"
import { APIError, type Preview as Grant } from "@sandbox/sdk"
import { useEffect, useId, useLayoutEffect, useState } from "react"
import { useSession } from "../../model/context.tsx"
import { useLocale } from "../../model/locale.tsx"
import { Modal, useAction } from "../../ui/Controls.tsx"

type View = Grant | Pick<Grant, "previewId" | "expiresAt">

export default function Preview({ id, ports }: { id: string; ports: number[] }) {
  const { t, list } = useLocale()
  const { client } = useSession()
  const [open, show] = useState(false)
  const [port, set] = useState(String(ports[0] ?? ""))
  const [view, allow] = useState<View>()
  const [popup, attach] = useState<Window | null>(null)
  const [notice, announce] = useState<Key>()
  const hint = useId()
  const { act, disabled, pending, message } = useAction()
  const grant = view && "ticket" in view ? view : undefined
  function finish(key: Key) {
    allow(undefined)
    attach(null)
    announce(key)
  }

  // The grant belongs to the job, even while its dialog is closed.
  useEffect(() => {
    if (!view) return
    const timer = window.setTimeout(
      () => finish("ticket" in view ? "previewExpired" : "previewEnded"),
      Math.max(0, Date.parse(view.expiresAt) - Date.now()),
    )
    return () => window.clearTimeout(timer)
  }, [view])

  useLayoutEffect(() => {
    if (!grant || !popup || disabled) return
    const { previewId, expiresAt } = grant
    const origin = new URL(grant.url).origin
    const receive = (e: MessageEvent) => {
      if (e.origin !== origin || e.source !== popup || e.data !== "sandbox-preview-ready") return
      window.removeEventListener("message", receive)
      if (Date.parse(expiresAt) <= Date.now()) return finish("previewExpired")
      popup.postMessage({ ticket: grant.ticket }, origin)
      // Never offer a retry of a ticket that has left the management page.
      allow({ previewId, expiresAt })
      attach(null)
      announce("previewSent")
    }
    window.addEventListener("message", receive)
    const poll = window.setInterval(() => {
      if (popup.closed) {
        attach(null)
        announce("previewClosed")
      }
    }, 500)
    return () => {
      window.clearInterval(poll)
      window.removeEventListener("message", receive)
    }
  }, [popup, grant, disabled])

  function launch(current: Grant) {
    if (Date.parse(current.expiresAt) <= Date.now()) return finish("previewExpired")
    const next = window.open(current.url, "_blank")
    attach(next)
    announce(next ? "previewConnecting" : "previewBlocked")
  }

  async function revoke(current: View) {
    attach(null)
    announce(undefined)
    try {
      await client.revokePreview(id, current.previewId)
      finish("revoked")
    } catch (error) {
      if (error instanceof APIError && error.status === 404) return finish("previewEnded")
      throw error
    }
  }

  return (
    <>
      <button type="button" onClick={() => show(true)}>
        {t("preview")}
      </button>
      {open && (
        <Modal title={t("preview")} close={() => show(false)} locked={pending}>
          {notice && <p role="status">{t(notice)}</p>}
          {grant ? (
            <button
              type="button"
              data-initial
              disabled={disabled || !!popup}
              onClick={() => launch(grant)}
            >
              {t("previewOpen")}
            </button>
          ) : (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault()
                void act(async () => {
                  if (!ports.includes(Number(port))) throw new APIError(403, "port_not_allowed")
                  const preview = await client.preview(id, Number(port))
                  const url = new URL(preview.url)
                  if (
                    url.protocol !== "http:" ||
                    url.hostname !== "127.0.0.2" ||
                    url.hostname === location.hostname ||
                    preview.url !== `${url.origin}/${preview.previewId}`
                  )
                    throw Error()
                  announce(undefined)
                  allow(preview)
                })
              }}
            >
              <label>
                {t("port")}
                <input
                  type="number"
                  aria-describedby={hint}
                  required
                  min={1024}
                  max={65535}
                  value={port}
                  onChange={(e) => set(e.target.value)}
                />
              </label>
              <small id={hint}>{t("previewPorts", { ports: list(ports.map(String)) })}</small>
              <button type="submit" disabled={disabled || !ports.length}>
                {t(view ? "previewAgain" : "confirm")}
              </button>
            </form>
          )}
          {view && (
            <button
              type="button"
              className="soft"
              disabled={disabled}
              onClick={() => void act(() => revoke(view))}
            >
              {t(grant ? "revoke" : "previewCancel")}
            </button>
          )}
          {message}
        </Modal>
      )}
    </>
  )
}
