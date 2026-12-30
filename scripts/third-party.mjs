// SPDX-License-Identifier: AGPL-3.0-only
// Run with Node 24. Only standard modules are needed before the frozen install.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"

const [mode, arg, output] = process.argv.slice(2)
const root = resolve(import.meta.dirname, "..")
process.chdir(root)
const read = (file) => fs.readFileSync(file, "utf8")
const json = (file) => JSON.parse(read(file))
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
const stringify = (value) => `${JSON.stringify(value, null, 2)}\n`
const platform = `${process.platform}-${process.arch}`
const pnpm = "pnpm@10.28.1"
assert.equal(json("package.json").packageManager, pnpm, "Review the pinned package manager")
assert.equal(process.versions.node.split(".")[0], "24", "Use Node 24")
const lock = read("pnpm-lock.yaml")
// Accept only the frozen registry-only v9 layout. Refuse new locator types,
// unhashed entries and lock format changes until reviewed.
const section = lock.split("\npackages:\n")[1]?.split("\nsnapshots:\n")[0]
assert(
  section &&
    lock.startsWith("lockfileVersion: '9.0'") &&
    !/(?:https?:\/\/|\bfile:|tarball:|git\+|patchedDependencies:)/.test(lock),
  "Unexpected dependency source or lock format",
)
const pins = new Map()
for (const [, key, digest] of section.matchAll(
  /^ {2}'?([^' \n]+)'?:\n {4}resolution: \{integrity: sha512-([A-Za-z0-9+/]{86}==)\}$/gm,
)) {
  assert(!pins.has(key), `Duplicate package ${key}`)
  pins.set(key, Buffer.from(digest, "base64").toString("hex"))
}
assert(
  pins.size && pins.size === section.match(/^ {2}\S/gm)?.length,
  "Every package must have a SHA-512 registry integrity",
)
const projects = [
  ...fs.globSync([
    "apps/*/package.json",
    "packages/*/package.json",
    "api/contracts/package.json",
    "sdk/typescript/package.json",
    "examples/typescript/package.json",
  ]),
]
  .map((p) => dirname(p))
  .sort()
const importers = [
  ...lock
    .split("\nimporters:\n")[1]
    .split("\npackages:\n")[0]
    .matchAll(/^ {2}([^ \n]+):$/gm),
]
  .map((m) => m[1])
  .filter((p) => p !== ".")
  .sort()
assert.deepEqual(projects, importers, "Workspace and lockfile disagree")
const asset = "apps/web/public/leaf.svg"
const adapter = "apps/web/vite.config.ts"
const doc = "THIRD_PARTY_NOTICES.md"
const texts = "LICENSES/web-notices.txt"

function files(base, skip = []) {
  const paths = []
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.includes(entry.name)) continue
      const file = join(dir, entry.name)
      if (entry.isDirectory()) walk(file)
      else {
        assert(entry.isFile(), `Unexpected link or special file in ${base}`)
        paths.push(relative(base, file))
      }
    }
  }
  walk(base)
  return paths.sort()
}

function inputs() {
  const paths = [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "tsconfig.base.json",
    "tsconfig.browser.json",
    "scripts/third-party.mjs",
    "scripts/offline-web.sh",
    doc,
    texts,
  ]
  for (const project of projects) {
    for (const name of files(project, ["node_modules", "dist", "coverage", ".vite", ".git"])) {
      if (
        !/^(?:package\.json|tsconfig(?:\.build)?\.json|index\.html|vite\.config\.ts|public\/(?:leaf\.svg|boot\.js)|(?:src|test|tests|migrations|samples)\/.+\.(?:ts|tsx|js|mjs|css|sql|svg|json))$/.test(
          name,
        )
      )
        continue
      paths.push(join(project, name))
    }
  }
  assert(paths.includes(asset) && paths.includes(adapter), "Missing web assets")
  return paths.sort()
}

function stage(dest) {
  for (const name of inputs()) {
    const target = join(dest, name)
    assert(
      fs.lstatSync(name).isFile() &&
        !/-----BEGIN [A-Z ]*PRIVATE KEY-----|_authToken\s*=|npm_[A-Za-z0-9]{32,}/.test(read(name)),
      `Unsafe build input ${name}`,
    )
    fs.mkdirSync(dirname(target), { recursive: true })
    fs.copyFileSync(name, target, fs.constants.COPYFILE_EXCL)
  }
}

// The pnpm isolated linker places an external package next to symlinks
// to its exact dependencies and peers. Resolve each instance separately
// before consolidating by locked package name and version.
function inventory() {
  const store = "node_modules/.pnpm"
  const packages = new Map()
  const records = new Map()
  for (const entry of fs.readdirSync(store).sort()) {
    if (entry === "node_modules" || entry.startsWith(".") || entry === "lock.yaml") continue
    const dir = join(store, entry, "node_modules")
    if (!fs.existsSync(dir)) continue
    for (const file of fs.globSync(["*/package.json", "@*/*/package.json"], { cwd: dir })) {
      const base = join(dir, dirname(file))
      if (fs.lstatSync(base).isSymbolicLink()) continue
      const m = json(join(base, "package.json"))
      const key = `${m.name}@${m.version}`
      assert(
        pins.has(key) && typeof m.license === "string",
        `Unknown package or missing license in ${key}`,
      )
      const item = packages.get(key) ?? {
        key,
        name: m.name,
        version: m.version,
        license: m.license,
        base,
        uses: new Set(),
        edges: new Set(),
      }
      packages.set(key, item)
      records.set(fs.realpathSync(base), { m, dir, item, seen: new Set() })
    }
  }
  const locals = new Map(projects.map((p) => [json(join(p, "package.json")).name, p]))
  function visit(m, dir, scope, parent) {
    const required = Object.keys(m.dependencies ?? {})
    const specs = new Set([
      ...required,
      ...Object.keys(m.optionalDependencies ?? {}),
      ...Object.keys(m.peerDependencies ?? {}),
    ])
    for (const dep of specs) {
      if (
        dep.startsWith("@types/") ||
        (dep === "typescript" && m.name === "i18next" && m.peerDependenciesMeta?.typescript?.optional)
      )
        continue
      const local = locals.get(dep)
      if (local) {
        visit(json(join(local, "package.json")), join(local, "node_modules"), scope, parent)
        continue
      }
      const path = join(dir, dep)
      if (!fs.existsSync(path)) {
        assert(
          !required.includes(dep) &&
            (m.optionalDependencies?.[dep] || m.peerDependenciesMeta?.[dep]?.optional),
          `Missing ${dep} for ${m.name}`,
        )
        continue
      }
      const record = records.get(fs.realpathSync(path))
      assert(record, `Untracked package ${dep} for ${m.name}`)
      parent?.edges.add(record.item.key)
      if (record.seen.has(scope)) continue
      record.seen.add(scope)
      record.item.uses.add(scope)
      visit(record.m, record.dir, scope, record.item)
    }
  }
  for (const project of projects) {
    const scope =
      project.startsWith("apps/control") || project === "packages/control"
        ? "control-plane"
        : project.startsWith("packages/") || project === "apps/web"
          ? "browser"
          : "SDK and examples"
    visit(json(join(project, "package.json")), join(project, "node_modules"), scope)
  }
  const all = [...packages.keys()].sort().map((key) => packages.get(key))
  const vite = all.find((p) => p.name === "vite")
  assert(vite, "Missing Vite")
  vite.uses.add("browser helper")
  assert(
    packages.get("@xterm/xterm@6.0.0")?.uses.has("browser") &&
      read(adapter).includes("sandbox-xterm-styles") &&
      read(adapter).includes("csp-nonce"),
    "Review xterm version and style adaptation",
  )
  assert(read(asset).includes("SPDX-License-Identifier: AGPL-3.0-only"), "Review first-party leaf.svg")
  return all
}

function licenseText(p, all) {
  const names = fs
    .readdirSync(p.base)
    .filter((n) => /^(?:licen[cs]e|copying|notice|copyright|third[-_]?party)(?:$|[-._])/i.test(n))
    .sort()
  let body = names
    .filter((n) => fs.statSync(join(p.base, n)).isFile())
    .map((n) => read(join(p.base, n)).trim())
    .join("\n\n")
  if (!body && ["pgpass", "pg-types"].includes(p.name))
    body = read(join(p.base, "README.md"))
      .split(/^## license\s*$/im)[1]
      ?.trim()
  if (!body && !p.uses.size) {
    // Architecture-only packages publish the license with the parent tool.
    const parent = [
      ["@biomejs/cli-", "@biomejs/biome"],
      ["@esbuild/", "esbuild"],
      ["@oxc-parser/", "oxc-parser"],
      ["@oxc-resolver/", "oxc-resolver"],
      ["@rollup/rollup-", "rollup"],
    ].find(([prefix]) => p.name.startsWith(prefix))
    if (parent) {
      const source = all.find((x) => x.name === parent[1] && x.version === p.version)
      assert(source, `Missing upstream tool for ${p.key}`)
      body = `License distributed with ${source.key}\n\n${licenseText(source, all)}`
    } else if (p.key === "stackback@0.0.2" && p.license === "MIT") {
      body = `The published package declares MIT and credits Roman Shtylman. It contains no separate license file. The MIT permission and warranty terms follow.\n\n${licenseText(
        all.find((x) => x.name === "pgpass"),
        all,
      )
        .split("\n")
        .slice(1)
        .join("\n")
        .trim()}`
    }
  }
  assert(body && body.length > 200 && !body.includes("\0"), `Review license material for ${p.key}`)
  return body.replace(/[ \t]+$/gm, "")
}

function notices(all, write) {
  const shipped = all.filter((p) => p.uses.size)
  const table = shipped
    .map((p) => `| ${p.name} | ${p.version} | ${p.license} | ${[...p.uses].sort().join(", ")} |`)
    .join("\n")
  const overview = `# Third-party materials

The Go executables include the Go runtime and standard library under the [Go license](LICENSES/Go-BSD-3-Clause.txt). Check compiler attribution for the toolchain used to distribute each build.

## Shipped JavaScript

This inventory covers the production dependency graph of the browser, control plane, SDK and examples, including transitive packages and optional language support. It includes the Vite runtime helper injected into browser output. Some dependencies are removed by tree shaking. Retain the [full notices and permission texts](LICENSES/web-notices.txt) with distributions.

The MIT-licensed @xterm/xterm 6.0.0 is adapted at build time in [the Vite configuration](apps/web/vite.config.ts). The transformation binds style elements to the page CSP nonce and applies cell decorations through CSSOM. The upstream package in the offline kit is unchanged. [leaf.svg](apps/web/public/leaf.svg) is a first-party Sandbox asset under AGPL-3.0-only.

| Package | Version | License | Used by |
| --- | --- | --- | --- |
${table}

## Development and operator dependencies

The [offline developer kit](deploy/offline-web.md) carries its own platform-specific CycloneDX SBOM and separate build and test notices, including Node.js, pnpm, TypeScript, Vite and native tools. The pinned package graph comes from pnpm-lock.yaml. Regenerate this inventory with node scripts/third-party.mjs --write after a frozen installation.

Docker CLI, Docker Engine, Linux, the browser, systemd, Bash and container images are supplied separately by the operator. Their respective licenses apply. Record image digests and review package notices before redistributing any image.

The full [GNU AGPL version 3](LICENSES/AGPL-3.0-only.txt) and [Apache License version 2.0](LICENSES/Apache-2.0.txt) texts are included for their respective modules.
`
  const licenses = shipped
    .map((p) => {
      const body = licenseText(p, all)
      return `===== ${p.key} | ${p.license} =====\n\n${p.name === "vite" ? body.split("# Licenses of bundled dependencies")[0].trim() : body}\n`
    })
    .join("\n")
  for (const [name, data] of [
    [doc, overview],
    [texts, licenses],
  ]) {
    if (write) fs.writeFileSync(name, data)
    else assert(read(name) === data, `Stale ${name}. Regenerate with --write`)
  }
  console.log(
    `Verified ${shipped.length} runtime and ${all.length - shipped.length} development packages`,
  )
}

function sbom(all) {
  const reference = (key) => `pkg:npm/${key.replace(/^@/, "%40")}`
  const components = all.map((p) => {
    const purl = reference(p.key)
    const data = {
      type: "library",
      "bom-ref": purl,
      name: p.name,
      version: p.version,
      purl,
      scope: p.uses.size ? "required" : "excluded",
      licenses: [{ expression: p.license }],
      hashes: [{ alg: "SHA-512", content: pins.get(p.key) }],
      properties: [
        { name: "sandbox:usage", value: p.uses.size ? [...p.uses].sort().join(", ") : "build and test" },
      ],
    }
    if (p.name === "@xterm/xterm")
      data.pedigree = {
        notes: "Vite binds styles to the page nonce and uses CSSOM. See apps/web/vite.config.ts.",
      }
    return data
  })
  components.push(
    {
      type: "application",
      name: "Node.js",
      version: process.versions.node,
      scope: "excluded",
      licenses: [{ license: { id: "MIT" } }],
      hashes: [{ alg: "SHA-256", content: hash(process.execPath) }],
    },
    {
      type: "application",
      name: "pnpm",
      version: pnpm.slice(5),
      scope: "excluded",
      licenses: [{ license: { id: "MIT" } }],
      hashes: [
        { alg: "SHA-256", content: "52128de921542b1faa91c4c7dec5e88c5736ccb6006b879401e90db275ee4719" },
      ],
    },
    {
      type: "file",
      name: asset,
      scope: "required",
      licenses: [{ license: { id: "AGPL-3.0-only" } }],
      hashes: [{ alg: "SHA-256", content: hash(asset) }],
    },
  )
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      component: { type: "application", name: "Ramulus Sandbox" },
      properties: [
        { name: "sandbox:platform", value: platform },
        { name: "sandbox:lock-sha256", value: hash("pnpm-lock.yaml") },
      ],
    },
    components,
    dependencies: all
      .filter((p) => p.uses.size)
      .map((p) => ({ ref: reference(p.key), dependsOn: [...p.edges].sort().map(reference) })),
  }
}

function digestTree(dir, exclude = []) {
  return Object.fromEntries(files(dir, exclude).map((name) => [name, hash(join(dir, name))]))
}

function products() {
  const result = {}
  for (const dir of [
    "internal/web/ui",
    ...projects.filter((p) => p !== "apps/web").map((p) => join(p, "dist")),
  ]) {
    if (!fs.existsSync(dir)) {
      assert(
        dir !== "internal/web/ui" && !json(join(dirname(dir), "package.json")).scripts?.build,
        `Missing output ${dir}`,
      )
      continue
    }
    const entries = digestTree(dir)
    assert(Object.keys(entries).length, `Empty output ${dir}`)
    for (const [file, sha] of Object.entries(entries)) result[join(dir, file)] = sha
  }
  assert(hash(asset) === result["internal/web/ui/leaf.svg"], "leaf.svg was not copied exactly")
  return result
}

function verifyMaps(actual, expected, label) {
  for (const key of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
    assert(actual[key] === expected[key], `${label} mismatch at ${key}`)
  }
}

function metadata(kit) {
  const manifest = join(kit, "manifest.json")
  return {
    format: 1,
    platform,
    node: process.versions.node,
    pnpm,
    libc:
      process.platform === "linux"
        ? (process.report.getReport().header.glibcVersionRuntime ?? "musl")
        : null,
    inputs: Object.fromEntries(inputs().map((p) => [p, hash(p)])),
    files: Object.fromEntries(
      files(kit)
        .filter((f) => join(kit, f) !== manifest)
        .map((f) => [f, hash(join(kit, f))]),
    ),
  }
}

// Only pack the private store built for this exact lock. Never export the
// projects directory, user configuration, metadata cache or side effects.
function checkStore(kit, all) {
  const dir = join(kit, "store/v10")
  assert.deepEqual(fs.readdirSync(dir).sort(), ["files", "index"], "Unexpected store data")
  const expected = new Set(all.map((p) => p.key))
  const blobs = new Set()
  for (const file of files(join(dir, "index"))) {
    const index = json(join(dir, "index", file))
    const key = `${index.name}@${index.version}`
    assert(expected.delete(key) && !index.sideEffects, `Unexpected store index ${key}`)
    assert(
      file.replace("/", "").startsWith(pins.get(key).slice(0, 64)),
      `Unmatched store integrity for ${key}`,
    )
    for (const [name, info] of Object.entries(index.files)) {
      assert(
        !/(^|\/)(?:\.npmrc|\.env(?:\.|$)|\.git(?:\/|$)|id_rsa|[^/]+\.(?:key|pem)$)/i.test(name) &&
          !name.startsWith("/") &&
          !name.split("/").includes(".."),
        `Review private package entry in ${key}`,
      )
      assert(info.integrity.startsWith("sha512-"))
      const digest = Buffer.from(info.integrity.slice(7), "base64").toString("hex")
      blobs.add(`${digest.slice(0, 2)}/${digest.slice(2)}${info.mode & 0o111 ? "-exec" : ""}`)
    }
  }
  assert.equal(expected.size, 0, "Incomplete pnpm store")
  for (const file of files(join(dir, "files"))) {
    assert(blobs.delete(file), "Extraneous pnpm content")
    const digest = createHash("sha512")
      .update(fs.readFileSync(join(dir, "files", file)))
      .digest("hex")
    assert.equal(file.replace("/", "").replace(/-exec$/, ""), digest, "Damaged pnpm content")
  }
  assert.equal(blobs.size, 0, "Missing pnpm content")
}

function seal(kit, all) {
  checkStore(kit, all)
  const development = all.filter((p) => !p.uses.size || p.name === "vite")
  fs.writeFileSync(
    join(kit, "tool-notices.txt"),
    development.map((p) => `===== ${p.key} | ${p.license} =====\n\n${licenseText(p, all)}\n`).join("\n"),
  )
  fs.writeFileSync(join(kit, "sbom.cdx.json"), stringify(sbom(all)))
  fs.writeFileSync(join(kit, "outputs.json"), stringify(products()))
  fs.writeFileSync(join(kit, "manifest.json"), stringify(metadata(kit)))
}

if (mode === "--stage") stage(resolve(arg))
else if (mode === "--validate" || mode === "--validate-dependencies") {
  const expected = json(join(arg, "manifest.json"))
  const actual = metadata(arg)
  for (const field of ["format", "platform", "node", "pnpm", "libc"])
    assert.equal(actual[field], expected[field], `Incompatible ${field}`)
  if (mode === "--validate-dependencies") {
    const dependencies = (inputs) =>
      Object.fromEntries(
        Object.entries(inputs).filter(
          ([file]) =>
            file === "pnpm-lock.yaml" ||
            file === "pnpm-workspace.yaml" ||
            basename(file) === "package.json",
        ),
      )
    verifyMaps(dependencies(actual.inputs), dependencies(expected.inputs), "Dependency")
  } else verifyMaps(actual.inputs, expected.inputs, "Source")
  verifyMaps(actual.files, expected.files, "Kit")
} else if (mode === "--check-source") {
  const release = resolve(arg)
  for (const path of inputs()) {
    const copy = join(release, path)
    assert(fs.lstatSync(copy).isFile() && hash(copy) === hash(path), `Unmatched source ${path}`)
  }
  verifyMaps(
    digestTree(join(release, "internal/web/ui")),
    digestTree("internal/web/ui"),
    "Released assets",
  )
} else if (mode === "--compare") {
  const got = products()
  verifyMaps(got, json(join(arg, "outputs.json")), "Build")
  if (output && fs.existsSync(output))
    verifyMaps(digestTree(output), digestTree("internal/web/ui"), "Embedded assets")
  console.log(`Verified ${Object.keys(got).length} rebuilt files`)
} else {
  assert(
    ["--write", "--check", "--sbom", "--seal"].includes(mode),
    "Expected --write, --check or --sbom FILE",
  )
  const all = inventory()
  notices(all, mode === "--write")
  if (mode === "--sbom") fs.writeFileSync(arg, stringify(sbom(all)), { flag: "wx" })
  if (mode === "--seal") seal(arg, all)
}
