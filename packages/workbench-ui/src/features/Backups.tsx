// SPDX-License-Identifier: AGPL-3.0-only

import type { Snapshot, Volume } from "@sandbox/sdk"
import { useState } from "react"
import { Result, useData, useDialog, useInfo, useVolumes } from "../model/context.tsx"
import { useLocale } from "../model/locale.tsx"
import Delete from "./Delete.tsx"
import { Restore } from "./Dialogs.tsx"
import { Protection } from "./Workspace.tsx"
export default function Backups({ volume }: { volume?: Volume }) {
  const { t, date } = useLocale()
  const info = useInfo()
  const open = useDialog()
  const query = useData("snapshots")
  const vs = useVolumes()
  const [source, restore] = useState<Snapshot>()
  const [deleting, remove] = useState<string>()
  return (
    <div className="content stack">
      {volume && <Protection volume={volume} />}
      <div className="row">
        <h2>{t("snapshot")}</h2>
        <div className="inline">
          {!info.volumeId && (
            <button type="button" onClick={() => open({ kind: "import" })}>
              {t("import")}
            </button>
          )}
          {info.admin && (
            <button type="button" onClick={() => open({ kind: "external" })}>
              {t("external")}
            </button>
          )}
        </div>
      </div>
      <Result query={query}>
        {(rows) => {
          const matches = rows.filter((v) => !volume || volume.id === v.volumeId)
          return matches.length ? (
            matches.map((s) => (
              <div className="item" key={s.id}>
                <div className="grow">
                  <strong>{vs.data?.find((v) => v.id === s.volumeId)?.name ?? s.volumeId}</strong>
                  <p>
                    {t(s.automatic ? "auto" : "manual")} · {date(s.createdAt)}
                  </p>
                  <code>{s.id}</code>
                  {s.invalid ? (
                    <p className="warning">{t("snapshotInvalid")}</p>
                  ) : s.verifiedAt ? (
                    <small>
                      {t("snapshotVerified")} · {date(s.verifiedAt)}
                    </small>
                  ) : null}
                </div>
                <div className="inline">
                  {!info.volumeId && (
                    <button type="button" disabled={s.invalid} onClick={() => restore(s)}>
                      {t("restore")}
                    </button>
                  )}
                  {info.admin && (
                    <button type="button" className="danger" onClick={() => remove(s.id)}>
                      {t("delete")}
                    </button>
                  )}
                </div>
              </div>
            ))
          ) : (
            <p>{t("empty")}</p>
          )
        }}
      </Result>
      {source && (
        <Restore
          mode="restore"
          source={source.id}
          at={source.createdAt}
          close={() => restore(undefined)}
        />
      )}
      {deleting && <Delete id={deleting} close={() => remove(undefined)} />}
    </div>
  )
}
