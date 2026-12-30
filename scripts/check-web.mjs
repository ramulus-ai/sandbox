// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { gzipSync } from "node:zlib"

const dir = resolve(import.meta.dirname, "../internal/web/ui")
const get = (file) => readFileSync(resolve(dir, file))
const manifest = JSON.parse(get(".vite/manifest.json"))
const keys = Object.keys(manifest)
const sizes = new Map()
function weight(name) {
  assert.match(name, /^(?:assets\/)?[\w.-]+\.(css|js)$/)
  if (!sizes.has(name)) sizes.set(name, gzipSync(get(name), { level: 9 }).byteLength)
  return sizes.get(name)
}
function find(prefix) {
  const matches = keys.filter(
    (key) =>
      manifest[key].file.startsWith("assets/" + prefix + "-") && manifest[key].file.endsWith(".js"),
  )
  assert.equal(matches.length, 1, "Expected one chunk for " + prefix)
  return matches[0]
}
function cost(...entries) {
  const seen = new Set()
  const files = new Set(["boot.js"])
  function visit(key) {
    if (seen.has(key)) return
    seen.add(key)
    const chunk = manifest[key]
    assert.ok(chunk, "Missing chunk " + key)
    files.add(chunk.file)
    for (const file of chunk.css ?? []) files.add(file)
    for (const child of chunk.imports ?? []) visit(child)
  }
  for (const entry of entries) visit(entry)
  return {
    entries: [...seen],
    files: [...files],
    gzipKiB: [...files].reduce((sum, name) => sum + weight(name), 0) / 1024,
  }
}
// Rollup can merge the public SDK facade with a shared chunk. The login
// form and saved-session path both import the same lazy SDK entry.
const loginEntry = find("Login")
const authImports = [...new Set(manifest[loginEntry].dynamicImports ?? [])]
assert.equal(authImports.length, 1, "Expected one lazy pairing and authentication dependency")
const [sdk] = authImports
// Session restoration may live in its own static dependency of the boot entry.
const startupGraph = cost("index.html").entries
assert(startupGraph.includes(loginEntry))
assert(manifest[sdk]?.isDynamicEntry)
assert(
  startupGraph.some((key) => key !== loginEntry && manifest[key].dynamicImports?.includes(sdk)),
  "Expected saved sessions and pairing to share a lazy SDK",
)
const totals = {}
for (const lang of ["en", "zh-CN"]) {
  const startup = ["index.html", find(lang)]
  const signedIn = [...startup, sdk, find("Shell")]
  const login = cost(...startup)
  const home = cost(...signedIn)
  const line = cost(...signedIn, find("Terminal"))
  for (const stage of [login, home, line]) {
    assert(
      !stage.files.some((f) =>
        /\/(?:Editor|xterm|Tty|Team|Settings|Grant|Activity|Virtual|Preview)-/.test(f),
      ),
      JSON.stringify(stage),
    )
    assert(!stage.files.includes(manifest[find(lang === "en" ? "zh-CN" : "en")].file))
  }
  assert(!login.files.includes(manifest[find("Shell")].file))
  assert(!login.files.includes(manifest[sdk].file), "SDK loaded before authentication")
  for (const [name, stage] of Object.entries({ login, home, line })) {
    console.log(lang, name, stage.gzipKiB.toFixed(2), "KiB gzip", stage.files.join(" "))
    totals[lang + "." + name] = stage.gzipKiB
  }
  assert(login.gzipKiB <= 180 && home.gzipKiB <= 350, "Startup transfer budget exceeded")
}
const assets = readdirSync(resolve(dir, "assets"))
for (const file of assets) {
  assert(!/\.test\.|\.map$|fixture/i.test(file))
  weight("assets/" + file)
}
console.log(
  assets.length,
  "assets",
  ([...sizes.values()].reduce((n, v) => n + v, 0) / 1024).toFixed(2),
  "KiB gzip including optional modules",
)
if (process.argv.includes("--json"))
  console.log(JSON.stringify({ totals, files: Object.fromEntries(sizes) }, null, 2))
