// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { useLocale } from "../model/locale.tsx"
import type { Platform } from "../model/session.ts"
import { Copy, Disclosure, plainKey, Segments, Toggle, Tool, useAction } from "../ui/Controls.tsx"
import { Brand, Icon } from "../ui/Icon.tsx"
export function Preferences() {
  const { t, theme, chooseTheme, preference, chooseLanguage } = useLocale()
  return (
    <div className="stack">
      <div className="row">
        <span>{t("theme")}</span>
        <Segments
          label={t("theme")}
          value={theme}
          onChange={chooseTheme}
          items={[
            ["system", t("system")],
            ["light", t("light")],
            ["dark", t("dark")],
          ]}
        />
      </div>
      <div className="row">
        <span>{t("language")}</span>
        <Segments
          label={t("language")}
          value={preference}
          onChange={chooseLanguage}
          items={[
            ["system", t("system")],
            ["zh-CN", "简体中文"],
            ["en", "English"],
          ]}
        />
      </div>
    </div>
  )
}
export function Login({
  platform,
  connect,
  expired,
  secure,
  resume,
}: {
  platform: Platform
  connect: (token: string, remember: boolean, signal?: AbortSignal) => Promise<void>
  resume?: { state: "checking" | "retry"; retry: () => void; different: () => void } | undefined
  expired: boolean
  secure: boolean
}) {
  const { t, theme, chooseTheme, lang, chooseLanguage } = useLocale()
  const [token, setToken] = useState("")
  const [remember, setRemember] = useState(false)
  const [code, show] = useState("")
  const [seconds, tick] = useState(0)
  const [step, setStep] = useState<"request" | "code" | "connect">()
  const manual = useRef<AbortController | undefined>(undefined)
  const pairing = useRef<AbortController | undefined>(undefined)
  const pairButton = useRef<HTMLButtonElement>(null)
  const pairCode = useRef<HTMLHeadingElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const alternate = useRef<HTMLButtonElement>(null)
  const rememberChoice = useRef(false)
  const focusLogin = useRef(Boolean(resume || expired))
  const pairHelp = useId()
  const { pending, act, message } = useAction()
  const keepDevice = (value: boolean) => {
    rememberChoice.current = value
    setRemember(value)
  }
  useLayoutEffect(() => {
    if (step === "code") pairCode.current?.focus()
    else if (step) cancelButton.current?.focus()
    if (!step && !resume && !pending && focusLogin.current) {
      focusLogin.current = false
      pairButton.current?.focus()
    }
  }, [step, pending, resume])
  useEffect(() => {
    function cancel() {
      manual.current?.abort()
      pairing.current?.abort()
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && plainKey(event)) cancel()
    }
    window.addEventListener("pagehide", cancel)
    document.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("pagehide", cancel)
      document.removeEventListener("keydown", onKey)
      cancel()
    }
  }, [])
  function pair() {
    void act(async () => {
      const ac = new AbortController()
      pairing.current = ac
      focusLogin.current = true
      setStep("request")
      setToken("")
      let timer: number | undefined
      let elapsed = false
      let deadline = 0
      function update() {
        const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
        tick(left)
        if (!left) {
          elapsed = true
          ac.abort()
        }
      }
      function stopClock() {
        clearInterval(timer)
        document.removeEventListener("visibilitychange", update)
        show("")
      }
      try {
        const { pairDevice } = await import("@sandbox/sdk")
        const value = await pairDevice(
          ac.signal,
          (value, end) => {
            deadline = Date.parse(end)
            show(value)
            setStep("code")
            update()
            timer = window.setInterval(update, 1000)
            document.addEventListener("visibilitychange", update)
          },
          { baseUrl: platform.origin, fetch: platform.fetch },
        )
        stopClock()
        ac.signal.throwIfAborted()
        setStep("connect")
        await connect(value, rememberChoice.current, ac.signal)
      } catch (error) {
        if (ac.signal.aborted && !elapsed) return
        const status = error && typeof error === "object" && "status" in error ? error.status : null
        if (elapsed || status === 410) throw { code: "pairing_expired" }
        if (status === 429) throw { code: "pairLimit" }
        if (status === 0 || status === 408 || (typeof status === "number" && status >= 500))
          throw { code: "pairUnavailable" }
        throw { code: "pairFail" }
      } finally {
        stopClock()
        setStep(undefined)
        pairing.current = undefined
      }
    })
  }
  return (
    <div className="login">
      <header className="row">
        <div className="inline">
          <Brand />
          <strong>Ramulus Sandbox</strong>
        </div>
        <div className="inline">
          <button
            type="button"
            className="plain"
            onClick={() => chooseLanguage(lang === "en" ? "zh-CN" : "en")}
          >
            {lang === "en" ? "简体中文" : "English"}
          </button>
          <Tool
            icon="sun"
            label={t("theme")}
            onClick={() =>
              chooseTheme(
                theme === "dark" ||
                  (theme === "system" && matchMedia("(prefers-color-scheme:dark)").matches)
                  ? "light"
                  : "dark",
              )
            }
          />
        </div>
      </header>
      <div className="login-body">
        <section className="connect-card stack">
          <div className="sprout">
            <Brand />
          </div>
          <h1>{t("loginTitle")}</h1>
          <p>{t("loginText")}</p>
          <div className="host">
            <Icon name={secure ? "lock" : "activity"} />
            <bdi>{platform.origin}</bdi>
            <small>{location.protocol === "https:" ? t("secure") : secure ? t("local") : ""}</small>
          </div>
          {!secure ? (
            <p role="alert">{t("unsafe")}</p>
          ) : resume ? (
            <>
              {resume.state === "checking" ? (
                <p role="status">{t("deviceConnecting")}</p>
              ) : (
                <>
                  <p role="alert">{t("deviceRetry")}</p>
                  <button
                    type="button"
                    className="primary"
                    onClick={() => {
                      alternate.current?.focus()
                      resume.retry()
                    }}
                  >
                    {t("retry")}
                  </button>
                </>
              )}
              <button
                type="button"
                ref={alternate}
                className="alternate"
                onClick={() => {
                  focusLogin.current = true
                  resume.different()
                }}
              >
                {t("differentLogin")}
              </button>
            </>
          ) : step ? (
            <>
              {step === "code" ? (
                <>
                  <h2
                    className="code"
                    ref={pairCode}
                    tabIndex={-1}
                    aria-label={t("pairCode") + " " + code.split("").join(" ")}
                    aria-describedby={pairHelp}
                  >
                    {code.slice(0, 4)} {code.slice(4)}
                  </h2>
                  <p id={pairHelp}>{t("pairHelp")}</p>
                  <small role="timer" aria-live="off">
                    {t("expiresIn", { seconds })}
                  </small>
                  <Toggle label={t("remember")} value={remember} change={keepDevice} />
                </>
              ) : (
                <p role="status">{t(step === "request" ? "pairStarting" : "deviceConnecting")}</p>
              )}
              <div className="inline">
                {step === "code" && <Copy text={code} />}
                <button type="button" ref={cancelButton} onClick={() => pairing.current?.abort()}>
                  {t("cancel")}
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                className="primary"
                ref={pairButton}
                onClick={pair}
                disabled={pending}
              >
                <Icon name="workspaces" />
                {t("pair")}
              </button>
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!token.trim()) return
                  void act(async () => {
                    const ac = new AbortController()
                    manual.current = ac
                    try {
                      await connect(token.trim(), remember, ac.signal)
                      setToken("")
                    } catch (error) {
                      if (!ac.signal.aborted) throw error
                    } finally {
                      manual.current = undefined
                    }
                  })
                }}
              >
                <label>
                  {t("token")}
                  <input
                    type="password"
                    readOnly={pending}
                    autoComplete="off"
                    placeholder={t("tokenField")}
                    required
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                </label>
                <Toggle label={t("remember")} value={remember} change={keepDevice} />
                <button type="submit" disabled={pending || !token.trim()}>
                  {pending ? t("pending") : t("login")}
                  <Icon name="chev" />
                </button>
              </form>
              <Disclosure label={t("adminHelp")}>
                <p>{t("adminFile")}</p>
              </Disclosure>
            </>
          )}
          {message ?? (expired && !step && !resume ? <p role="alert">{t("unauthorized")}</p> : null)}
        </section>
      </div>
      <footer>
        <a href="/source.tar.gz">{t("source")}</a>
        <a href="/classic">{t("classic")}</a>
      </footer>
    </div>
  )
}
