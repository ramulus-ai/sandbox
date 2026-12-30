// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { test } from "node:test"
import { readRebuild, sameFiles, verifyStatement } from "./verify-platforms.mjs"

const digest = (n) => n.toString(16).padStart(64, "0")
const hash = (n) => ({ hashes: [{ alg: "SHA-256", content: digest(n) }] })
const entry = "apps/control-plane/dist/main.js"
const artwork = "apps/web/public/leaf.svg"
const goRuntime = { name: "Go runtime and standard library", version: "go1.25.0", scope: "required" }

function library(name, usage, version = "1.0.0") {
  const purl = `pkg:npm/${name}@${version}`
  return {
    type: "library",
    "bom-ref": purl,
    purl,
    name,
    version,
    scope: usage === "build and test" ? "excluded" : "required",
    properties: [{ name: "sandbox:usage", value: usage }],
    licenses: [{ expression: "MIT" }],
    hashes: [{ alg: "SHA-512", content: digest(8).repeat(2) }],
  }
}

function fixture(kind = "team") {
  const team = kind === "team"
  const source = digest(1),
    bundle = digest(2),
    sbomHash = digest(3)
  const image = digest(19)
  const kit = {
    archive: digest(4),
    manifestHash: digest(5),
    sbomHash: digest(6),
    sbom: {
      bomFormat: "CycloneDX",
      specVersion: "1.6",
      components: [
        { name: "Node.js", scope: "excluded", ...hash(10) },
        { name: "pnpm", scope: "excluded", ...hash(12) },
        { name: artwork, scope: "required", ...hash(16) },
        library("pg", "control-plane"),
        library("hono", "control-plane"),
        library("zod", "SDK and examples, browser, control-plane"),
        library("vite", "browser helper"),
        { ...library("xterm", "browser"), pedigree: { notes: "Browser style adaptation" } },
        library("sdk-only", "SDK and examples"),
        library("typescript", "build and test"),
        library("zod", "build and test", "2.0.0"),
      ],
      dependencies: [{ ref: "pkg:npm/pg@1.0.0", dependsOn: ["pkg:npm/zod@1.0.0"] }],
    },
    outputHash: digest(7),
    outputs: { [entry]: digest(8) },
    manifest: {
      platform: "linux-x64",
      node: "24.22.2",
      pnpm: "pnpm@10.28.1",
      libc: "2.39",
      inputs: { "pnpm-lock.yaml": digest(9), [artwork]: digest(16) },
      files: { node: digest(10), "node-LICENSE": digest(11), "pnpm.tgz": digest(12) },
    },
  }
  const statement = {
    candidate: `test-${kind}-linux-amd64`,
    revision: source,
    platform: "linux/amd64",
    ...(team ? { sourceSha256: source } : { imageSha256: image }),
    format: team ? "ramulus-sandbox-team-v1" : "ramulus-sandbox-release-v1",
    toolchain: team ? "node@24.22.2 pnpm@10.28.1" : goRuntime.version,
    files: {
      "source.tar.gz": source,
      [team ? "team.tar.gz" : "bundle.tar.gz"]: bundle,
      "sbom.json": sbomHash,
      "offline.tar.gz": kit.archive,
      ...(team
        ? {
            node: digest(10),
            "node-LICENSE": digest(11),
            [entry]: digest(8),
            control: digest(13),
            runtimeFilesSha256: digest(14),
            runtimeLinksSha256: digest(15),
          }
        : { sandbox: digest(17), sandboxd: digest(18) }),
    },
    dependencies: {
      developerPlatform: "linux-x64",
      node: "24.22.2",
      pnpm: "pnpm@10.28.1",
      libc: "2.39",
      pnpmLockSha256: digest(9),
      manifestSha256: digest(5),
      kitSbomSha256: digest(6),
      outputsSha256: digest(7),
    },
  }
  const sbom = {
    ...structuredClone(kit.sbom),
    metadata: {
      component: { version: statement.candidate, ...hash(2) },
      properties: Object.entries({
        target: "linux/amd64",
        revision: source,
        "source-sha256": source,
        ...(team ? {} : { "image-sha256": image }),
        platform: "linux-x64",
        "lock-sha256": digest(9),
        "offline-sha256": kit.archive,
      }).map(([name, value]) => ({ name: `sandbox:${name}`, value })),
    },
  }
  for (const c of sbom.components) {
    if (c.name === artwork) c.version = source
    if (c.name === "sdk-only") c.scope = "excluded"
    if (["pg", "hono", "Node.js"].includes(c.name)) c.scope = team ? "required" : "excluded"
  }
  if (!team) {
    sbom.components.push(
      { name: "sandbox", scope: "required", ...hash(17) },
      { name: "sandboxd", scope: "required", ...hash(18) },
      { ...goRuntime },
    )
  }
  return {
    source,
    bundle,
    sbomHash,
    arch: "amd64",
    candidate: "test",
    kind,
    image,
    kit,
    statement,
    sbom,
  }
}

test("independent statements and inventory must refer to the same target and inputs", () => {
  verifyStatement(fixture())
  for (const edit of [
    (r) => (r.kit.manifest.platform = "linux-arm64"),
    (r) => (r.statement.files["offline.tar.gz"] = digest(77)),
    (r) => (r.statement.dependencies.outputsSha256 = digest(33)),
    (r) => (r.statement.sourceSha256 = digest(99)),
    (r) => (r.statement.files[entry] = digest(99)),
    (r) => (r.statement.candidate = "stale-team-linux-amd64"),
    (r) => (r.sbom.metadata.component.hashes[0].content = digest(33)),
    (r) => r.sbom.metadata.properties.push(r.sbom.metadata.properties[0]),
    (r) => (r.sbom.components[0].hashes[0].content = digest(89)),
    (r) => delete r.statement.files.runtimeLinksSha256,
  ]) {
    const row = fixture()
    edit(row)
    assert.throws(() => verifyStatement(row), assert.AssertionError)
  }
})

for (const kind of ["sandbox", "team"]) {
  test(`${kind} scopes account for shared packages and the browser helper`, () => {
    const row = fixture(kind)
    const before = structuredClone(row.kit.sbom)
    row.sbom.components.reverse()
    verifyStatement(row)
    assert.deepEqual(row.kit.sbom, before)
    for (const c of row.sbom.components) {
      const scope = c.scope
      c.scope = scope === "required" ? "excluded" : "required"
      assert.throws(() => verifyStatement(row), assert.AssertionError, c.name)
      c.scope = scope
    }
  })

  test(`${kind} preserves excluded packages, usage, attribution and dependency edges`, () => {
    for (const edit of [
      (bom) => (bom.components = bom.components.filter((c) => c.name !== "typescript")),
      (bom) => bom.components.push(library("extra", "build and test")),
      (bom) => bom.components.push(bom.components[0]),
      (bom) => (bom.components.find((c) => c.name === artwork).version = digest(99)),
      (bom) => (bom.components.find((c) => c.name === "pg").properties[0].value = "browser"),
      (bom) => (bom.components.find((c) => c.name === "pg").hashes[0].content = digest(99).repeat(2)),
      (bom) => delete bom.components.find((c) => c.name === "sdk-only").licenses,
      (bom) => delete bom.components.find((c) => c.name === "xterm").pedigree,
      (bom) => (bom.dependencies[0].dependsOn = []),
    ]) {
      const row = fixture(kind)
      edit(row.sbom)
      assert.throws(() => verifyStatement(row), assert.AssertionError)
    }
  })
}

test("ambiguous kit usage and inconsistent kit scopes fail even when copied to the release", () => {
  for (const edit of [
    (c) => delete c.properties,
    (c) => c.properties.push(c.properties[0]),
    (c) => (c.properties[0].value = "browser, browser"),
    (c) => (c.properties[0].value = "browser, build and test"),
    (c) => (c.properties[0].value = "browser, future-role"),
    (c) => (c.scope = "excluded"),
  ]) {
    const row = fixture()
    for (const bom of [row.sbom, row.kit.sbom]) edit(bom.components.find((c) => c.name === "xterm"))
    assert.throws(() => verifyStatement(row), assert.AssertionError)
  }
})

test("the Linux node inventory contains just the three commands and their required Go runtime", () => {
  const row = fixture()
  const { statement, sbom } = row
  row.kind = "node"
  delete row.kit
  statement.candidate = "test-node-linux-amd64"
  sbom.metadata.component.version = statement.candidate
  statement.format = "ramulus-sandbox-node-v1"
  statement.toolchain = goRuntime.version
  statement.files = { "source.tar.gz": row.source, "node.tar.gz": row.bundle, "sbom.json": row.sbomHash }
  sbom.metadata.properties = sbom.metadata.properties.slice(0, 3)
  sbom.components = [{ ...goRuntime }]
  for (const name of ["dedicated/sandbox-node", "storage/sandbox-node", "storage/sandbox-store"]) {
    const n = sbom.components.length
    statement.files[name] = digest(n)
    sbom.components.push({ name, scope: "required", ...hash(n) })
  }
  verifyStatement(row)
  for (const c of sbom.components) {
    c.scope = "excluded"
    assert.throws(() => verifyStatement(row), assert.AssertionError)
    c.scope = "required"
  }
  sbom.components.push(library("pg", "control-plane"))
  assert.throws(() => verifyStatement(row), assert.AssertionError)
})

test("equality includes non-UI outputs, extra files and every digest", () => {
  const files = { "internal/web/ui/index.html": digest(2), [entry]: digest(3) }
  sameFiles("output", files, { [entry]: digest(3), "internal/web/ui/index.html": digest(2) })
  for (const other of [
    { ...files, [entry]: digest(9) },
    { "internal/web/ui/index.html": digest(2) },
    { ...files, unexpected: digest(2) },
  ]) {
    assert.throws(() => sameFiles("output", files, other), assert.AssertionError)
  }
})

test("the observed rebuild has its own complete, unique file list", () => {
  const line = `${digest(1)}  app.js\n`
  const expected = { "app.js": digest(1) }
  sameFiles("rebuild", expected, readRebuild(line))
  for (const invalid of [line + line, "", "0  app.js", "invalid"])
    assert.throws(() => readRebuild(invalid))
  assert.throws(() => sameFiles("rebuild", expected, readRebuild(`${digest(2)}  app.js\n`)))
})
