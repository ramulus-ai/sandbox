// SPDX-License-Identifier: AGPL-3.0-only

import type { Key } from "@sandbox/i18n"
import {
  type ButtonHTMLAttributes,
  Component,
  type ComponentType,
  createContext,
  createElement,
  type ReactNode,
  lazy as reactLazy,
  Suspense,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { describe, useLocale } from "../model/locale.tsx"
import { Icon, type IconName } from "./Icon.tsx"

export function Tool({
  label,
  icon,
  ...props
}: { label: string; icon: IconName } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className="circle" aria-label={label} title={label} {...props}>
      <Icon name={icon} />
    </button>
  )
}
export function Copy({ text }: { text: string }) {
  const { t } = useLocale()
  const [state, change] = useState<Key>("copy")
  useEffect(() => {
    if (state !== "copy") {
      const id = setTimeout(() => change("copy"), 1800)
      return () => clearTimeout(id)
    }
  }, [state])
  return (
    <button
      className="soft"
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          change("copied")
        } catch {
          change("error")
        }
      }}
    >
      <Icon name={state === "copied" ? "check" : "copy"} />
      {t(state)}
    </button>
  )
}
export function Disclosure({
  label,
  children,
}: {
  label: string
  children: ReactNode | (() => ReactNode)
}) {
  const [open, set] = useState(false)
  const id = useId()
  return (
    <div>
      <button
        className="plain disclosure"
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => set(!open)}
      >
        <Icon name="chev" />
        {label}
      </button>
      <div id={id} hidden={!open}>
        {typeof children === "function" ? (open ? children() : null) : children}
      </div>
    </div>
  )
}
// The final IME keydown can carry 229 after isComposing has already cleared.
export function isComposing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229
}
export function plainKey(event: KeyboardEvent) {
  return !(
    event.defaultPrevented ||
    isComposing(event) ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  )
}
export function Segments<T extends string>({
  label,
  items,
  value,
  onChange,
}: {
  label: string
  items: readonly (readonly [T, string])[]
  value: T
  onChange: (v: T) => void
}) {
  return (
    <fieldset className="segments" aria-label={label}>
      {items.map(([k, text], index) => (
        <button
          key={k}
          type="button"
          aria-pressed={value === k}
          onClick={() => onChange(k)}
          onKeyDown={(e) => {
            if (!plainKey(e.nativeEvent)) return
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault()
              const next = (items.length + index + (e.key === "ArrowLeft" ? -1 : 1)) % items.length
              const el = e.currentTarget.parentElement?.children[next] as HTMLButtonElement
              el.focus()
              el.click()
            }
          }}
        >
          {text}
        </button>
      ))}
    </fieldset>
  )
}
export function Choice({
  title,
  hint,
  icon,
  selected,
  onClick,
}: {
  title: string
  hint: string
  icon: IconName
  selected: boolean
  onClick: () => void
}) {
  return (
    <button type="button" aria-pressed={selected} className="choice" onClick={onClick}>
      <Icon name={icon} size={22} />
      <span>
        <strong>{title}</strong>
        <small>{hint}</small>
      </span>
      {selected && <Icon name="check" />}
    </button>
  )
}
export function Toggle({
  label,
  value,
  change,
}: {
  label: string
  value: boolean
  change: (v: boolean) => void
}) {
  return (
    <button
      className="toggle"
      type="button"
      role="switch"
      aria-checked={value}
      onClick={() => change(!value)}
    >
      <span>{label}</span>
      <i />
    </button>
  )
}
export function Modal({
  title,
  children,
  close,
  locked = false,
  step,
}: {
  title: string
  children: ReactNode
  close: () => void
  locked?: boolean
  step?: number
}) {
  const { t } = useLocale()
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const start = useRef<{ pointer: number; y: number } | null>(null)
  const dismiss = () => {
    if (!locked) close()
  }
  useLayoutEffect(() => {
    const d = ref.current
    if (!d) return
    const prior = document.activeElement
    // A background refresh may remove the triggering row while the dialog is open.
    const targets = [prior, prior?.nextElementSibling, prior?.previousElementSibling]
    d.showModal()
    const field = d.querySelector<HTMLElement>("input:not([type=file]),textarea,[data-initial]")
    field?.focus()
    // A short viewport may already include the keyboard when the dialog opens.
    // Initial focus alone can put the last line under the sticky actions.
    if (field instanceof HTMLTextAreaElement && field.form)
      field.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
    const a = matchMedia("(prefers-reduced-motion: reduce)").matches
      ? null
      : d.animate?.(
          [
            { opacity: 0, transform: "translateY(12px)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 220, easing: "ease-out" },
        )
    void a?.finished.catch(() => {
      /* dismissal can interrupt opening */
    })
    return () => {
      a?.cancel()
      d.close()
      for (const target of targets) {
        if (!(target instanceof HTMLElement) || !target.isConnected) continue
        if (target !== prior && target.tabIndex < 0) continue
        target.focus({ preventScroll: true })
        if (document.activeElement === target) break
      }
    }
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return
        e.preventDefault()
        dismiss()
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) dismiss()
      }}
    >
      <div className="dialog-inner">
        <header
          className="row"
          onPointerDown={(e) => {
            if (e.pointerType === "touch" && e.isPrimary && !(e.target as Element).closest("button")) {
              start.current = { pointer: e.pointerId, y: e.clientY }
              e.currentTarget.setPointerCapture(e.pointerId)
            }
          }}
          onLostPointerCapture={() => (start.current = null)}
          onPointerCancel={() => (start.current = null)}
          onPointerUp={(e) => {
            const origin = start.current
            if (origin?.pointer !== e.pointerId) return
            start.current = null
            if (e.clientY - origin.y > 70) dismiss()
          }}
        >
          <h2 id={id}>{title}</h2>
          <Tool label={t("close")} icon="close" disabled={locked} onClick={dismiss} />
        </header>
        {step !== undefined && (
          <div
            className="steps"
            role="progressbar"
            aria-valuenow={step}
            aria-valuemin={1}
            aria-valuemax={3}
            aria-labelledby={id}
          >
            {[1, 2, 3].map((n) => (
              <i key={n} data-active={step >= n} />
            ))}
          </div>
        )}
        <div className="modal-body stack">{children}</div>
      </div>
    </dialog>
  )
}
// React caches a failed lazy() promise. Reset only the failed imports on explicit retry.
const resetFailed = new Set<() => void>()
export function lazy<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>) {
  const attempt = () =>
    reactLazy(() =>
      load().catch((error) => {
        resetFailed.add(reset)
        throw error
      }),
    )
  let component = attempt()
  function reset() {
    component = attempt()
  }
  return function Deferred(props: Props) {
    return createElement(component as ComponentType<Props>, props)
  }
}
const states = new Set([
  "ready",
  "stopped",
  "busy",
  "running",
  "failed",
  "canceled",
  "timed_out",
  "recovery",
  "succeeded",
  "interrupted",
  "queued",
  "revoked",
  "live",
  "syncing",
  "polling",
  "draining",
  "online",
  "leased",
  "blocked",
  "assigned",
  "canceling",
  "quarantined",
])
export function statusKey(value: string): Key {
  return states.has(value) ? (value as Key) : "unknown"
}
export function Status({ value }: { value: string }) {
  const { t } = useLocale()
  const state = statusKey(value)
  return (
    <span className="status" data-state={state}>
      {t(state)}
    </span>
  )
}
export const Disconnected = createContext(false)
export function useAction() {
  const offline = useContext(Disconnected)
  const [pending, setPending] = useState(false)
  const [error, fail] = useState<unknown>()
  const [blocked, block] = useState(false)
  const lock = useRef(false)
  const { t } = useLocale()
  const uncertainKey =
    blocked && error && typeof error === "object" && "key" in error && typeof error.key === "string"
      ? error.key
      : undefined
  function resolveKey(key: string) {
    if (key !== uncertainKey || lock.current) return
    block(false)
    fail(undefined)
  }
  async function act(fn: () => Promise<unknown>, replay?: string) {
    if (lock.current || (blocked && (!replay || replay !== uncertainKey)) || offline) return
    lock.current = true
    setPending(true)
    fail(undefined)
    try {
      await fn()
      block(false)
    } catch (e) {
      fail(e)
      if (e && typeof e === "object" && ("key" in e || ("code" in e && e.code === "unknown_outcome")))
        block(true)
      else block(false)
    } finally {
      setPending(false)
      lock.current = false
    }
  }
  const message = error ? (
    <p role="alert" className="warning">
      {describe(error, t)}{" "}
      {typeof error === "object" && "operationId" in error && (
        <code>{String(error.operationId ?? "")}</code>
      )}
    </p>
  ) : null
  return {
    act,
    pending,
    disabled: pending || blocked || offline,
    message,
    error,
    blocked,
    fail,
    resolveKey,
    uncertainKey,
    offline,
  }
}
export function Loading() {
  const { t } = useLocale()
  return (
    <div className="loading" role="status">
      {t("loading")}
    </div>
  )
}
function Failure({ retry }: { retry: () => void }) {
  const { t } = useLocale()
  return (
    <div className="stack">
      <p role="alert">{t("chunkError")}</p>
      <button type="button" onClick={retry}>
        {t("tryAgain")}
      </button>
      {document.querySelector('meta[name="sandbox-mode"]')?.getAttribute("content") === "team" ? (
        <a href="/source.tar.gz">{t("source")}</a>
      ) : (
        <a href="/classic">{t("classic")}</a>
      )}
    </div>
  )
}
class Boundary extends Component<
  { children: ReactNode; retry: () => void; scope: string },
  { failed: boolean; scope: string }
> {
  override state = { failed: false, scope: this.props.scope }
  // Reset a failure when leaving its route without remounting healthy activity trees.
  static getDerivedStateFromProps({ scope }: { scope: string }, previous: { scope: string }) {
    return scope === previous.scope ? null : { scope, failed: false }
  }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? <Failure retry={this.props.retry} /> : this.props.children
  }
}
export function Panel({ children, scope = "" }: { children: ReactNode; scope?: string }) {
  const [id, set] = useState(0)
  return (
    <Boundary
      scope={scope}
      key={id}
      retry={() => {
        for (const reset of resetFailed) reset()
        resetFailed.clear()
        set(id + 1)
      }}
    >
      <Suspense fallback={<Loading />}>{children}</Suspense>
    </Boundary>
  )
}
