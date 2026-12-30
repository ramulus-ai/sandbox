// SPDX-License-Identifier: AGPL-3.0-only
import type { Key } from "@sandbox/i18n"
import type { RunView } from "@sandbox/sdk"
import { useLocale } from "../../model/locale.tsx"

const reasons = new Map<string, Key>([
  ["waiting_for_capacity", "waitingCapacity"],
  ["no_available_nodes", "noNodes"],
  ["no_compatible_nodes", "noMatch"],
  ["project_concurrency", "projectLimit"],
  ["pool_frozen", "frozenPool"],
  ["storage_paused", "storagePaused"],
  ["admission_paused", "schedulingPaused"],
  ["shared_unverified", "reviewRequired"],
  ["budget_exceeded", "budget_exceeded"],
])

export function QueueReason({ run }: { run: RunView }) {
  const { t } = useLocale()
  return run.state === "queued" ? (
    <small>{t(reasons.get(run.reason ?? "") ?? "waitingPlacement")}</small>
  ) : null
}

function span(start?: string, end?: string) {
  if (!start || !end) return
  const value = Date.parse(end) - Date.parse(start)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

// Use server timestamps only. A cancellation before dispatch has no execution
// interval. An unverified node report cannot establish a duration.
export function RunTimes({ run }: { run: RunView }) {
  const { t, num, date } = useLocale()
  if (run.state === "queued")
    return (
      <div className="run-deadline">
        <span>{t("queueDeadline")}</span>
        <time dateTime={run.deadline}>{date(run.deadline, "medium")}</time>
      </div>
    )
  const neverStarted = run.reason === "canceled_before_dispatch" || run.reason === "queue_expired"
  const wait = span(run.createdAt, run.startedAt ?? (neverStarted ? run.finishedAt : undefined))
  const duration = span(run.startedAt, run.finishedAt)
  const unknown = run.reason === "unknown_duration"
  const format = (n: number) =>
    n < 1000 ? t("milliseconds", { n: num(n) }) : t("runtimeSeconds", { n: num(n / 1000) })
  if (wait === undefined && duration === undefined && !unknown) return null
  return (
    <dl className="run-times">
      {wait !== undefined && (
        <div>
          <dt>{t("queueTime")}</dt>
          <dd>{format(wait)}</dd>
        </div>
      )}
      {(unknown || duration !== undefined) && (
        <div>
          <dt>{t("executionTime")}</dt>
          <dd>{unknown || duration === undefined ? t("durationUnknown") : format(duration)}</dd>
        </div>
      )}
    </dl>
  )
}
