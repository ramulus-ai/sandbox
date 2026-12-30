// SPDX-License-Identifier: AGPL-3.0-only
import type { Key, Locale } from "@sandbox/i18n"
import { useEffect, useMemo, useRef, useState } from "react"
import { z } from "zod/mini"
import { describe, download, useLocale } from "../../model/locale.tsx"
import { Disclosure, Loading } from "../../ui/Controls.tsx"
import { page, type TeamRequest } from "./api.ts"

const storage = new Map<string, Key>([
  ["volume_byte_ms", "storedVolume"],
  ["snapshot_byte_ms", "storedSnapshot"],
  ["replica_byte_ms", "storedReplica"],
])
const gibHour = 1024n ** 3n * 3600000n

// Keep fractional byte-hours out of the wire format and downloaded ledger.
// Only the summary label rounds. Quantities of 1,000 GiB·h and above use whole hours.
function hours(units: bigint, { t, num }: Locale) {
  if (units > 0n && units * 10n < gibHour) return t("storageTrace")
  const step = units >= 1000n * gibHour ? gibHour : gibHour / 10n
  const rounded = (units + step / 2n) / step
  const value = num(step === gibHour ? rounded : Number(rounded) / 10)
  return t(units % step === 0n ? "storageHours" : "storageRounded", { value })
}

const text = z.string(),
  value = z.nullable(z.number()),
  list = z.array(text),
  nonnegative = z.int().check(z.gte(0)),
  count = z.record(text, nonnegative)
const totals = z
  .record(text, z.union([nonnegative, text]))
  .check(
    z.refine((units) =>
      Object.entries(units).every(
        ([meter, n]) =>
          typeof n === "number" ||
          (storage.has(meter) &&
            /^[1-9][0-9]{15,34}$/.test(n) &&
            BigInt(n) > BigInt(Number.MAX_SAFE_INTEGER)),
      ),
    ),
  )
const cost = z
  .object({
    from: text,
    to: text,
    byMeter: count,
    units: totals,
    confirmedMicros: nonnegative,
    rejectedMicros: nonnegative,
    unknown: list,
    late: list,
    reversals: list,
    sourceIds: list,
    costPerSuccessMicros: value,
  })
  .check(
    z.refine(({ byMeter, units }) => {
      const keys = Object.keys(byMeter)
      return keys.length === Object.keys(units).length && keys.every((key) => Object.hasOwn(units, key))
    }),
  )
const instant = z.iso.datetime()
const ledger = page(
  z
    .object({
      entryId: text,
      resourceId: text,
      runId: z.optional(text),
      attemptId: z.optional(text),
      meter: text,
      rule: text,
      evidence: text,
      startAt: instant,
      endAt: instant,
      units: z.nullable(nonnegative),
      micros: z.nullable(nonnegative),
      disposition: z.enum(["confirmed", "unknown", "rejected", "reversal"]),
      recordedAt: instant,
      corrects: z.optional(text),
      reverses: z.optional(text),
    })
    .check(z.refine((item) => Date.parse(item.startAt) <= Date.parse(item.endAt))),
)
const usagePage = z.extend(ledger, {
  revision: z.string().check(z.regex(/^[a-f0-9]{64}$/)),
  costs: z.optional(cost),
})
const day = 86400000
const iso = (ms: number) => new Date(ms).toISOString()
export function interval(first: string, last: string) {
  const a = Date.parse(first + "T00:00:00Z"),
    b = Date.parse(last + "T00:00:00Z") + day
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b - a > 366 * day) return
  return new URLSearchParams({ from: iso(a), to: iso(b) }).toString()
}
export function Costs({ api }: { api: TeamRequest }) {
  const locale = useLocale()
  const { t, num, lang } = locale
  const date = useMemo(
    () => new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" }),
    [lang],
  )
  const [first, begin] = useState(() => iso(Date.now() - 29 * day).slice(0, 10))
  const [last, end] = useState(() => iso(Date.now()).slice(0, 10))
  type Summary = { api: TeamRequest; revision: string; costs: z.infer<typeof cost> }
  type Query = { period: string | undefined; cursors: string[]; cached?: Summary }
  const [query, change] = useState<Query>(() => ({ period: interval(first, last), cursors: [] }))
  const [result, show] = useState<{
    query: Query
    api: TeamRequest
    report?: { revision: string; costs: z.infer<typeof cost>; entries: z.infer<typeof ledger> }
    issue?: unknown
  }>()
  const current = result?.api === api && result.query === query ? result : undefined
  const report = current?.report
  useEffect(() => {
    if (!query.period) return
    const ac = new AbortController()
    const cached = query.cached?.api === api ? query.cached : undefined
    const params = new URLSearchParams(query.period)
    params.set("summary", cached?.revision ?? "include")
    const cursor = query.cursors.at(-1)
    if (cursor) params.set("cursor", cursor)
    const read = async () => {
      const {
        costs: fresh,
        revision,
        ...entries
      } = await api("ledger?" + params, usagePage, { signal: ac.signal })
      if (ac.signal.aborted) return
      const costs = fresh ?? (cached?.revision === revision ? cached.costs : undefined)
      if (!costs || costs.from !== params.get("from") || costs.to !== params.get("to"))
        throw new Error("usage_window_mismatch")
      show({ api, query, report: { costs, revision, entries } })
    }
    void read().catch((issue) => {
      if (!ac.signal.aborted) show({ api, query, issue })
    })
    return () => ac.abort()
  }, [api, query])
  const heading = useRef<HTMLHeadingElement>(null)
  const moveFocus = useRef(false)
  useEffect(() => {
    if (!current || !moveFocus.current) return
    moveFocus.current = false
    if (report && heading.current) {
      heading.current.focus({ preventScroll: true })
      heading.current.scrollIntoView({ block: "start" })
    }
  }, [current, report])
  function navigate(cursors: string[]) {
    if (report) {
      moveFocus.current = true
      change({
        period: query.period,
        cursors,
        cached: { api, revision: report.revision, costs: report.costs },
      })
    }
  }
  const pageNumber = query.cursors.length + 1
  const after = report?.entries.nextCursor
  const controls = report && (after || pageNumber > 1) && (
    <div className="inline">
      {pageNumber > 2 && (
        <button type="button" onClick={() => navigate([])}>
          {t("firstPage")}
        </button>
      )}
      {pageNumber > 1 && (
        <button type="button" onClick={() => navigate(query.cursors.slice(0, -1))}>
          {t("previousPage")}
        </button>
      )}
      {after && (
        <button type="button" onClick={() => navigate([...query.cursors, after])}>
          {t("nextPage")}
        </button>
      )}
    </div>
  )
  const amount = (n: number | null) => (n === null ? "—" : num(n))
  return (
    <section className="stack">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          change({ period: interval(first, last), cursors: [] })
        }}
      >
        <label>
          {t("fromDay")}
          <input type="date" required value={first} onChange={(e) => begin(e.target.value)} />
        </label>
        <label>
          {t("toDay")}
          <input type="date" required value={last} onChange={(e) => end(e.target.value)} />
        </label>
        <button type="submit">{t("usageWindow")}</button>
      </form>
      {!query.period ? (
        <p role="alert">{t("timeWindowError")}</p>
      ) : current?.issue ? (
        <div className="row" role="alert">
          <p>{describe(current.issue, t)}</p>
          <button
            type="button"
            onClick={() => {
              moveFocus.current = true
              change({ period: query.period, cursors: query.cursors })
            }}
          >
            {t("retry")}
          </button>
        </div>
      ) : !report ? (
        <Loading />
      ) : (
        <>
          <div className="card stack">
            {(["confirmedMicros", "rejectedMicros", "costPerSuccessMicros"] as const).map((k) => (
              <div key={k} className="row">
                {t(k)}
                <strong>{amount(report.costs[k])}</strong>
              </div>
            ))}
            <small>{t("accountingWindow")}</small>
            {(["unknown", "late", "reversals", "sourceIds"] as const).map((k) => (
              <Disclosure
                key={k}
                label={t(k === "unknown" ? "usageUnknown" : k) + " · " + num(report.costs[k].length)}
              >
                {() => <pre>{report.costs[k].join("\n") || "—"}</pre>}
              </Disclosure>
            ))}
            <h3>{t("byMeter")}</h3>
            {Object.entries(report.costs.byMeter).map(([meter, amount]) => {
              const name = storage.get(meter)
              const units = report.costs.units[meter]
              if (units === undefined) return null
              const quantity = BigInt(units)
              return (
                <div className="row" key={meter}>
                  {name ? (
                    <Disclosure label={t(name) + " · " + hours(quantity, locale)}>
                      <code>{meter}</code>
                      <p>{t("storageExact", { value: num(quantity) })}</p>
                    </Disclosure>
                  ) : (
                    <>
                      <code>{meter}</code>
                      <span>
                        {t("units")} · {num(quantity)}
                      </span>
                    </>
                  )}
                  <strong>
                    {num(amount)} {t("costUnit")}
                  </strong>
                </div>
              )
            })}
          </div>
          <div className="row">
            <h2 className="ledger-heading" ref={heading} tabIndex={-1}>
              {t("ledger")} · {t("ledgerPage", { page: pageNumber })}
            </h2>
            {controls}
            <button
              type="button"
              onClick={() =>
                download(
                  new Blob([JSON.stringify({ costs: report.costs, entries: report.entries }, null, 2)], {
                    type: "application/json",
                  }),
                  "usage.json",
                )
              }
            >
              {t("ledgerExport")}
            </button>
          </div>
          {!report.entries.items.length && <p>{t("empty")}</p>}
          {report.entries.items.map((item) => (
            <div className="card stack" key={item.entryId}>
              <div className="row">
                <code>{item.meter}</code>
                <span>{t(item.disposition === "unknown" ? "usageUnknown" : item.disposition)}</span>
                <strong>
                  {amount(item.micros)} {t("costUnit")}
                </strong>
              </div>
              <small>
                {date.formatRange(new Date(item.startAt), new Date(item.endAt))} UTC · {t("units")}{" "}
                {amount(item.units)}
              </small>
              <Disclosure label={item.entryId}>
                <div className="stack">
                  <code>
                    {item.resourceId} {item.runId} {item.attemptId}
                  </code>
                  <code>{item.corrects ?? item.reverses}</code>
                  <small>
                    {t("recordedAt")} · {date.format(new Date(item.recordedAt))} UTC
                  </small>
                  <p>{item.rule}</p>
                  <code>
                    {t("evidence")} · {item.evidence}
                  </code>
                </div>
              </Disclosure>
            </div>
          ))}
          {report.entries.items.length > 5 && controls}
        </>
      )}
    </section>
  )
}
