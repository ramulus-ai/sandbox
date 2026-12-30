// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from "react"
import { Result, useData, useSession } from "../model/context.tsx"
import { useLocale } from "../model/locale.tsx"
import { Modal, useAction } from "../ui/Controls.tsx"
export default function Delete({
  id,
  volume = false,
  close,
}: {
  id: string
  volume?: boolean
  close: () => void
}) {
  const { client, active, store } = useSession()
  const { t, date } = useLocale()
  const [confirm, set] = useState("")
  const files = useData(["files", id], volume)
  const snapshots = useData("snapshots", volume)
  const recent = snapshots.data?.find((row) => row.volumeId === id)
  const { message, act, disabled, pending } = useAction()
  return (
    <Modal title={t(volume ? "removeVolume" : "removeSnapshot")} close={close} locked={pending}>
      <p>{t(volume ? "removeVolumeTip" : "removeSnapshotTip")}</p>
      <code>{id}</code>
      {volume && (
        <>
          <Result query={files}>
            {(rows) => (
              <>
                <strong>{t("fileCount", { count: rows.length })}</strong>
                <pre>{rows.map((f) => f.path).join("\n")}</pre>
              </>
            )}
          </Result>
          <Result query={snapshots}>
            {() =>
              recent ? (
                <small>
                  {date(recent.createdAt)} · {recent.id}
                </small>
              ) : (
                <p>{t("noBackup")}</p>
              )
            }
          </Result>
        </>
      )}
      <label>
        {t("exact")}
        <input value={confirm} onChange={(e) => set(e.target.value)} />
      </label>
      {message}
      <button
        type="button"
        className="danger"
        disabled={
          disabled ||
          confirm !== id ||
          (volume && (!files.data || !snapshots.data || !!files.error || !!snapshots.error))
        }
        onClick={() =>
          void act(async () => {
            if (volume) await client.removeVolume(id)
            else await client.removeSnapshot(id)
            if (!active()) return
            if (volume) {
              if (store.getState().draft?.volumeId === id) store.setState({ draft: undefined })
              location.hash = "#/workspaces"
            }
            close()
          })
        }
      >
        {t("delete")}
      </button>
    </Modal>
  )
}
