// SPDX-License-Identifier: AGPL-3.0-only
// Cross-check a local, unsigned review set after verifying its outer digest.
// Use the separately trusted release verifier for signed distributions.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, lstatSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
const sha = /^[0-9a-f]{64}$/
async function hash(path) {
  assert(lstatSync(path).isFile(), "Expected a regular file")
  const h = createHash("sha256")
  for await (const part of createReadStream(path)) h.update(part)
  return h.digest("hex")
}

// Only read the three named metadata files. Never execute tools from a kit.
function kitMember(archive, name) {
  return execFileSync("tar", ["-xOzf", archive, `offline-web/${name}`], {
    env: { PATH: process.env.PATH, LC_ALL: "C" },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120000,
  })
}

function componentHash(component) {
  const hashes = component.hashes.filter((h) => h.alg === "SHA-256")
  assert.equal(hashes.length, 1, component.name)
  assert.match(hashes[0].content, sha)
  return hashes[0].content
}

const artwork = "apps/web/public/leaf.svg"
const goRuntime = "Go runtime and standard library"
const roles = ["browser", "browser helper", "control-plane", "SDK and examples"]

// Derive runtime membership from the separate kit, never from the release's
// own usage labels. Keep every component, including excluded dependencies.
function releaseComponent(component, kind, source) {
  const { name, scope } = component
  if (name === artwork) {
    assert.equal(scope, "required", name)
    return { ...component, version: source }
  }
  if (name === "Node.js" || name === "pnpm") {
    assert.equal(scope, "excluded", name)
    return { ...component, scope: name === "Node.js" && kind === "team" ? "required" : "excluded" }
  }
  assert.equal(component.type, "library", name)
  const usage = component.properties?.filter((p) => p.name === "sandbox:usage")
  assert.equal(usage?.length, 1, `Expected one kit usage for ${name}`)
  assert.equal(typeof usage[0].value, "string", name)
  const labels = usage[0].value.split(", ")
  assert.equal(new Set(labels).size, labels.length, name)
  if (labels.includes("build and test")) {
    assert.equal(labels.length, 1, name)
    assert.equal(scope, "excluded", name)
    return component
  }
  assert.equal(scope, "required", name)
  for (const label of labels) assert(roles.includes(label), `Unknown kit usage for ${name}`)
  const browser = labels.includes("browser") || labels.includes("browser helper")
  const runtime = browser || (kind === "team" && labels.includes("control-plane"))
  return { ...component, scope: runtime ? "required" : "excluded" }
}

function verifyKitInventory(kind, sbom, kit, source) {
  assert.equal(kit.bomFormat, "CycloneDX")
  assert.equal(kit.specVersion, "1.6")
  assert(
    kit.components.some((c) => c.type === "library"),
    "Missing kit packages",
  )
  assert(Array.isArray(kit.dependencies))
  assert.deepEqual(sbom.dependencies, kit.dependencies, "Changed kit dependency graph")
  const id = (c) => c["bom-ref"] ?? c.name
  const remaining = new Map(sbom.components.map((c) => [id(c), c]))
  assert.equal(remaining.size, sbom.components.length, "Duplicate release component")
  for (const component of kit.components) {
    const ref = id(component)
    const expected = releaseComponent(component, kind, source)
    assert.deepEqual(remaining.get(ref), expected, `${kind} inventory mismatch at ${ref}`)
    remaining.delete(ref)
  }
  const extra = kind === "sandbox" ? ["sandbox", "sandboxd", goRuntime] : []
  assert.deepEqual(new Set(remaining.keys()), new Set(extra), "Unexpected release components")
}

export function sameFiles(kind, left, right) {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  assert(keys.size > 0, `Missing ${kind}`)
  for (const path of keys) {
    assert.match(left[path] ?? "", sha, `${kind} missing or malformed at ${path}`)
    assert.equal(right[path], left[path], `${kind} mismatch at ${path}`)
  }
}

export function verifyStatement({
  source,
  candidate,
  arch,
  kind,
  bundle,
  statement,
  sbom,
  sbomHash,
  kit,
  image,
}) {
  const target = `linux/${arch}`
  const platform = arch === "amd64" ? "linux-x64" : "linux-arm64"
  const label = [candidate, kind, "linux", arch].join("-")
  const key = kind === "sandbox" ? "bundle" : kind
  const schema = kind === "sandbox" ? "release" : kind
  const { files, dependencies: deps } = statement
  assert.equal(statement.candidate, label)
  assert.equal(statement.platform, target)
  assert.equal(statement.format, `ramulus-sandbox-${schema}-v1`)
  assert.equal(statement.revision, source)
  assert.equal(files["source.tar.gz"], source)
  assert.equal(files[`${key}.tar.gz`], bundle)
  assert.equal(files["sbom.json"], sbomHash)
  assert.equal(sbom.bomFormat, "CycloneDX")
  assert.equal(sbom.specVersion, "1.6")
  assert.equal(sbom.metadata.component.version, label)
  assert.equal(componentHash(sbom.metadata.component), bundle)
  const props = new Map(sbom.metadata.properties.map(({ name, value }) => [name, value]))
  assert.equal(props.size, sbom.metadata.properties.length)
  assert.equal(props.get("sandbox:target"), target)
  assert.equal(props.get("sandbox:revision"), source)
  assert.equal(props.get("sandbox:source-sha256"), source)
  if (kind === "sandbox") {
    assert.match(image, sha)
    assert.equal(statement.imageSha256, image)
    assert.equal(props.get("sandbox:image-sha256"), image)
  } else {
    assert.equal(statement.sourceSha256, source)
    assert(!props.has("sandbox:image-sha256"))
  }
  const member = (name) => {
    const matches = sbom.components.filter((c) => c.name === name)
    assert.equal(matches.length, 1, name)
    return matches[0]
  }
  const checkGo = (commands) => {
    for (const bin of commands) {
      const command = member(bin)
      assert.equal(command.scope, "required", bin)
      assert.equal(componentHash(command), files[bin], bin)
    }
    const runtime = member(goRuntime)
    assert.equal(runtime.scope, "required", goRuntime)
    assert.equal(runtime.version, statement.toolchain)
  }
  if (kind === "node") {
    assert.equal(sbom.components.length, 4)
    checkGo(["dedicated/sandbox-node", "storage/sandbox-node", "storage/sandbox-store"])
    assert(!Object.hasOwn(files, "offline.tar.gz"))
    return
  }
  assert.equal(kit.manifest.platform, platform)
  assert.equal(deps.developerPlatform, platform)
  assert.equal(props.get("sandbox:platform"), platform)
  assert.equal(props.get("sandbox:offline-sha256"), kit.archive)
  assert.equal(files["offline.tar.gz"], kit.archive)
  assert.equal(deps.manifestSha256, kit.manifestHash)
  assert.equal(deps.kitSbomSha256, kit.sbomHash)
  assert.equal(deps.outputsSha256, kit.outputHash)
  assert.equal(deps.pnpmLockSha256, kit.manifest.inputs["pnpm-lock.yaml"])
  assert.equal(props.get("sandbox:lock-sha256"), deps.pnpmLockSha256)
  for (const field of ["node", "pnpm", "libc"]) assert.equal(deps[field], kit.manifest[field])
  verifyKitInventory(kind, sbom, kit.sbom, source)
  assert.equal(componentHash(member("Node.js")), kit.manifest.files.node)
  assert.equal(componentHash(member("pnpm")), kit.manifest.files["pnpm.tgz"])
  assert.equal(componentHash(member(artwork)), kit.manifest.inputs[artwork])
  if (kind === "team") {
    assert.equal(files.node, kit.manifest.files.node)
    assert.equal(files["node-LICENSE"], kit.manifest.files["node-LICENSE"])
    assert.equal(
      files["apps/control-plane/dist/main.js"],
      kit.outputs["apps/control-plane/dist/main.js"],
    )
    for (const field of ["control", "runtimeFilesSha256", "runtimeLinksSha256"])
      assert.match(files[field], sha)
  } else {
    checkGo(["sandbox", "sandboxd"])
  }
}

// Recompute these rows from the actual output directory of each offline
// rebuild. The output manifest copied from the kit is a separate input.
export function readRebuild(text) {
  const files = Object.create(null)
  for (const row of text.trimEnd().split("\n")) {
    const match = /^([0-9a-f]{64}) {2}([^\r\n]+)$/.exec(row)
    assert(match, "Invalid rebuild digest row")
    assert(!Object.hasOwn(files, match[2]), "Duplicate rebuild path")
    files[match[2]] = match[1]
  }
  return files
}

export async function verifyPlatforms(root, candidate, source) {
  const path = (name) => join(root, name)
  const json = (name) => JSON.parse(readFileSync(path(name), "utf8"))
  assert.match(source, sha)
  assert.equal(await hash(path("source.tar.gz")), source)
  const index = json("observations/image-index.json")
  const targets = []
  let reference
  for (const arch of ["arm64", "amd64"]) {
    const descriptors = index.manifests.filter(
      (m) => m.platform?.os === "linux" && m.platform.architecture === arch,
    )
    assert.equal(descriptors.length, 1)
    const manifest = path(`observations/image-${arch}.json`)
    const image = await hash(manifest)
    assert.equal(descriptors[0].digest, `sha256:${image}`)
    assert.equal(descriptors[0].size, lstatSync(manifest).size)
    const name = `dev-kit-linux-${arch}.tar.gz`
    const archive = await hash(path(name))
    assert.equal(readFileSync(path(`${name}.sha256`), "utf8"), `${archive}  ${name}\n`)
    const metadata = kitMember(path(name), "manifest.json")
    const outputs = kitMember(path(name), "outputs.json")
    const inventory = kitMember(path(name), "sbom.cdx.json")
    const kit = {
      archive,
      manifest: JSON.parse(metadata),
      manifestHash: digest(metadata),
      outputs: JSON.parse(outputs),
      outputHash: digest(outputs),
      sbom: JSON.parse(inventory),
      sbomHash: digest(inventory),
    }
    const rebuilt = readRebuild(readFileSync(path(`observations/products-${arch}.sha256`), "utf8"))
    sameFiles(`Rebuild ${arch}`, kit.outputs, rebuilt)
    assert.equal(kit.manifest.format, 1)
    assert.equal(kit.manifest.files["outputs.json"], kit.outputHash)
    assert.equal(kit.manifest.files["sbom.cdx.json"], kit.sbomHash)
    assert.match(kit.manifest.inputs["pnpm-lock.yaml"], sha)
    assert.match(kit.outputs["apps/control-plane/dist/main.js"], sha)
    if (reference) {
      sameFiles("Build input", reference.manifest.inputs, kit.manifest.inputs)
      sameFiles("Build output", reference.outputs, kit.outputs)
      assert.notEqual(kit.manifest.files.node, reference.manifest.files.node)
      assert.notEqual(kit.archive, reference.archive)
      assert.notEqual(image, targets[0].image)
    } else reference = kit
    const files = {}
    for (const kind of ["node", "team", "sandbox"]) {
      const id = `${kind}-linux-${arch}`
      const statement = json(`${id}.unsigned.json`)
      const bundle = await hash(path(`${id}.tar.gz`))
      verifyStatement({
        source,
        candidate,
        arch,
        kind,
        bundle,
        statement,
        kit,
        image,
        sbom: json(`${id}.cdx.json`),
        sbomHash: await hash(path(`${id}.cdx.json`)),
      })
      files[kind] = bundle
    }
    targets.push({
      arch,
      image,
      files,
      kit: archive,
      platform: kit.manifest.platform,
      outputs: kit.outputHash,
    })
  }
  return {
    source,
    targets,
    inputs: Object.keys(reference.manifest.inputs).length,
    outputs: Object.keys(reference.outputs).length,
    signatureVerified: false,
  }
}

if (import.meta.main) {
  const [dir, candidate, source] = process.argv.slice(2)
  assert(
    dir && candidate && source && process.argv.length === 5,
    "Use node verify-platforms.mjs DIRECTORY CANDIDATE SOURCE_SHA256",
  )
  console.log(JSON.stringify(await verifyPlatforms(resolve(dir), candidate, source)))
}
