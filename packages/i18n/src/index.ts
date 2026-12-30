// SPDX-License-Identifier: AGPL-3.0-only
import { createInstance } from "i18next"
import ICU from "i18next-icu"
import type english from "./en.ts"
export type Preference = "system" | "zh-CN" | "en"
export type Key = keyof typeof english
export type Translate = (key: Key, params?: Record<string, string | number>) => string
export type Locale = Awaited<ReturnType<typeof loadLocale>>
export function resolveLocale(preference: Preference, system: string) {
  return preference === "system" ? (/^zh(-|$)/i.test(system) ? "zh-CN" : "en") : preference
}
export async function loadLocale(preference?: Preference) {
  if (!preference) {
    try {
      const saved = localStorage.getItem("sandbox.language")
      if (saved === "zh-CN" || saved === "en") preference = saved
    } catch {
      /* ephemeral */
    }
  }
  preference ??= "system"
  const lang = resolveLocale(preference, navigator.language)
  const strings = (await (lang === "en" ? import("./en.ts") : import("./zh-CN.ts")))
    .default satisfies Record<Key, string>
  const instance = createInstance()
  await instance.use(new ICU()).init({
    lng: lang,
    resources: { [lang]: { translation: strings } },
    fallbackLng: false,
    keySeparator: false,
    interpolation: { escapeValue: false },
  })
  const t: Translate = (key, params) => String(instance.t(key, { ...params }))
  const dateFmt = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" })
  const preciseFmt = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "medium" })
  const number = new Intl.NumberFormat(lang, { maximumFractionDigits: 1 })
  const listFmt = new Intl.ListFormat(lang)
  return {
    lang,
    preference,
    t,
    date: (s?: string | null, timeStyle: "short" | "medium" = "short") =>
      s && Number.isFinite(Date.parse(s))
        ? (timeStyle === "medium" ? preciseFmt : dateFmt).format(new Date(s))
        : "—",
    num: (n: number | bigint) => number.format(n),
    list: (values: string[]) => listFmt.format(values),
    bytes: (n: number) =>
      n >= 1048576
        ? number.format(n / 1048576) + " MiB"
        : n >= 1024
          ? number.format(n / 1024) + " KiB"
          : number.format(n) + " B",
  }
}
