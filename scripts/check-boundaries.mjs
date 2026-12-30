// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"

process.chdir(resolve(import.meta.dirname, ".."))
const edges = {
  contracts: [],
  sdk: ["contracts"],
  examples: ["sdk"],
  control: [],
  "control-plane": ["control"],
  i18n: [],
  "workbench-ui": ["i18n", "sdk"],
  web: ["i18n", "workbench-ui"],
}
const workspaces = globSync([
  "packages/*/package.json",
  "apps/*/package.json",
  "api/contracts/package.json",
  "sdk/typescript/package.json",
  "examples/typescript/package.json",
])
const names = new Set()
let checked = 0
for (const file of workspaces) {
  const root = dirname(file)
  const pkg = JSON.parse(readFileSync(file))
  const name = pkg.name.replace(/^@sandbox\//, "")
  const allowed = edges[name]
  assert(allowed && !names.has(name), "Unknown or duplicate package " + name)
  names.add(name)
  const client = ["contracts", "sdk", "examples"].includes(name)
  const browser = ["i18n", "workbench-ui", "web", "sdk", "contracts"].includes(name)
  assert.equal(pkg.license, client ? "Apache-2.0" : "AGPL-3.0-only", file)
  for (const [dep, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert(!dep.startsWith("@ramulus"), dep)
    if (dep.startsWith("@sandbox/")) assert(allowed.includes(dep.split("/")[1]), file + " -> " + dep)
    assert.equal(version, dep.startsWith("@sandbox/") ? "workspace:*" : "catalog:", file + " -> " + dep)
  }
  for (const path of globSync(root + "/src/**/*.{ts,tsx}")) {
    checked++
    const test = /\.test\.tsx?$/.test(path)
    const text = readFileSync(path, "utf8")
    assert(text.startsWith("// SPDX-License-Identifier: " + pkg.license), path)
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    function check(id, typeOnly = false) {
      if (id.startsWith(".")) {
        const target = relative(root, resolve(dirname(path), id))
        assert(!target.startsWith("..") && !target.startsWith("node_modules"), path + " -> " + id)
        if (!test) assert(!/\.test\.|^test\//.test(target), path + " -> " + id)
        return
      }
      if (id.startsWith("node:") || builtinModules.includes(id)) {
        assert(!browser || test, path + " -> " + id)
        return
      }
      const dep = id
        .split("/")
        .slice(0, id.startsWith("@") ? 2 : 1)
        .join("/")
      assert(
        pkg.dependencies?.[dep] || ((typeOnly || test) && pkg.devDependencies?.[dep]),
        path + " undeclared dependency " + dep,
      )
      if (dep.startsWith("@sandbox/"))
        assert(
          id === dep || (id === "@sandbox/workbench-ui/styles.css" && name === "web"),
          path + " -> " + id,
        )
    }
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
        check(node.moduleSpecifier.text, node.importClause?.isTypeOnly || node.isTypeOnly)
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        assert(ts.isStringLiteral(node.arguments[0]), path + " needs a statically checked import")
        check(node.arguments[0].text)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
}
assert.equal(names.size, Object.keys(edges).length)
console.log(
  "Package boundaries and license headers checked for",
  checked,
  "files in",
  names.size,
  "workspaces",
)
