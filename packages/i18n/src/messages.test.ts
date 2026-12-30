// SPDX-License-Identifier: AGPL-3.0-only

import IntlMessageFormat from "intl-messageformat"
import { expect, it } from "vitest"
import en from "./en.ts"
import { resolveLocale } from "./index.ts"
import zh from "./zh-CN.ts"

it("keeps message keys, parameters and ICU forms in sync", () => {
  expect(Object.keys(en)).toEqual(Object.keys(zh))
  const parameters = (s: string) => Array.from(s.matchAll(/{(\w+)[,}]/g), (m) => m[1]).sort()
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    expect(parameters(en[key]), key).toEqual(parameters(zh[key]))
    for (const message of [en[key], zh[key]]) expect(() => new IntlMessageFormat(message)).not.toThrow()
  }
  expect(resolveLocale("system", "zh-Hans")).toBe("zh-CN")
  expect(resolveLocale("system", "fr")).toBe("en")
})
