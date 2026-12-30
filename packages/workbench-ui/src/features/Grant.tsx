// SPDX-License-Identifier: AGPL-3.0-only
import { isValidName } from "@sandbox/sdk"
import { useState } from "react"
import { Result, useSession, useVolumes } from "../model/context.tsx"
import { useLocale } from "../model/locale.tsx"
import { Choice, Copy, Modal, Segments, Toggle, useAction } from "../ui/Controls.tsx"
import { NameField } from "../ui/NameField.tsx"
export default function Grant({ close }: { close: () => void }) {
  const { client } = useSession()
  const vs = useVolumes()
  const { t } = useLocale()
  const [mode, select] = useState<"issue" | "approve">("approve")
  const [step, move] = useState(1)
  const [name, set] = useState("")
  const [code, type] = useState("")
  const [ttl, time] = useState(86400)
  const [scope, target] = useState<string>()
  const [wide, confirmWide] = useState(false)
  const [result, done] = useState<{ token?: string; id: string }>()
  const { act, pending, disabled, message } = useAction()
  const blocked = disabled || !isValidName(name.trim()) || (step >= 2 && !scope && !wide)
  return (
    <Modal title={t(mode)} close={close} locked={pending} step={step}>
      {result ? (
        <>
          {result.token ? (
            <>
              <p>{t("secret")}</p>
              <code>{result.token}</code>
              <Copy text={result.token} />
            </>
          ) : (
            <p>{t("approved")}</p>
          )}
          <code>{result.id}</code>
          <button type="button" onClick={close}>
            {t("done")}
          </button>
        </>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            if (blocked) return
            if (step < 3) {
              move(step + 1)
              return
            }
            void act(async () => {
              if (mode === "approve") {
                const c = await client.approve(code, name.trim(), ttl, scope || undefined)
                done({ id: c.id })
              } else {
                const c = await client.issue(name.trim(), ttl, scope || undefined)
                done({ id: c.id, token: c.token })
              }
            })
          }}
        >
          {step === 1 ? (
            <>
              <Segments
                label={t("device")}
                value={mode}
                items={[
                  ["approve", t("approve")],
                  ["issue", t("issue")],
                ]}
                onChange={select}
              />
              {mode === "approve" && (
                <label>
                  {t("pairCode")}
                  <input
                    required
                    pattern="[A-F0-9]{8}"
                    value={code}
                    onChange={(e) => type(e.target.value.replace(/\s/g, "").toUpperCase())}
                  />
                </label>
              )}
              <NameField name={name} change={set} />
              <label>
                {t("ttl")}
                <input
                  type="number"
                  min={60}
                  max={2592000}
                  required
                  value={ttl}
                  onChange={(e) => time(+e.target.value)}
                />
              </label>
            </>
          ) : step === 2 ? (
            <Result query={vs}>
              {(rows) => (
                <>
                  {rows.map((v) => (
                    <Choice
                      key={v.id}
                      title={v.name}
                      hint={v.id}
                      icon="files"
                      selected={scope === v.id}
                      onClick={() => {
                        target(v.id)
                        confirmWide(false)
                      }}
                    />
                  ))}
                  {rows.length === 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        close()
                        location.hash = "#/workspaces"
                      }}
                    >
                      {t("create")}
                    </button>
                  )}
                  <Choice
                    icon="workspaces"
                    title={t("allAccess")}
                    hint={t("confirmAll")}
                    selected={scope === ""}
                    onClick={() => target("")}
                  />
                  {scope === "" && <Toggle label={t("confirmAll")} value={wide} change={confirmWide} />}
                </>
              )}
            </Result>
          ) : (
            <>
              <h2>{name}</h2>
              {mode === "approve" && <code>{code}</code>}
              <p>
                {t("scope")} · {scope || t("allAccess")}
              </p>
              <p>
                {t("ttl")} · {ttl}
              </p>
            </>
          )}
          {message}
          <footer>
            {step > 1 && (
              <button type="button" disabled={pending} onClick={() => move(step - 1)}>
                {t("back")}
              </button>
            )}
            <button type="submit" className="primary" disabled={blocked}>
              {t(step < 3 ? "next" : mode)}
            </button>
          </footer>
        </form>
      )}
    </Modal>
  )
}
