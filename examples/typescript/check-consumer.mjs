// SPDX-License-Identifier: Apache-2.0

// Run after building @sandbox/contracts and @sandbox/sdk. The consumer
// receives only the two archives and the exact installed copy of Zod.
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))
const work = mkdtempSync(join(tmpdir(), "sandbox-consumer-"))
const contracts = join(root, "api/contracts")
const manifest = join(contracts, "package.json")
const zod = dirname(createRequire(manifest).resolve("zod/package.json"))
const run = (cwd, cmd, args) =>
  execFileSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      npm_config_cache: join(work, "cache"),
      npm_config_audit: "false",
      npm_config_fund: "false",
    },
  })
try {
  for (const dir of [contracts, join(root, "sdk/typescript")]) {
    run(dir, "pnpm", ["pack", "--pack-destination", work])
  }
  const dependency = join(work, "dependency")
  cpSync(zod, dependency, { recursive: true, filter: (path) => !path.endsWith("/node_modules") })
  run(dependency, "npm", [
    "pack",
    "--offline",
    "--silent",
    "--ignore-scripts",
    "--pack-destination",
    work,
  ])
  const files = readdirSync(work)
    .filter((name) => name.endsWith(".tgz"))
    .map((name) => join(work, name))
  const client = join(work, "consumer")
  mkdirSync(client)
  writeFileSync(join(client, "package.json"), JSON.stringify({ private: true, type: "module" }))
  run(client, "npm", ["install", "--offline", "--ignore-scripts", "--no-fund", "--no-audit", ...files])
  writeFileSync(
    join(client, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023", "DOM", "DOM.Iterable"],
        module: "NodeNext",
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        types: [],
        outDir: "dist",
      },
      include: ["main.ts"],
    }),
  )
  writeFileSync(
    join(client, "main.ts"),
    `
import { SandboxClient, type Job, type JobIntent, type ProjectProjection } from "@sandbox/sdk"
import { jobRequest } from "@sandbox/contracts"
const intent:JobIntent=jobRequest.parse({command:["echo","ok"]})
const client=new SandboxClient("fixture",{fetch:async()=>Response.json({items:[]})})
const jobs:Job[]=await client.jobs()
const view:ProjectProjection|undefined=client.peek("projection")
if(view || jobs.length!==0 || intent.command.length!==2) throw Error("Invalid consumer")
client.close()
`,
  )
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc")
  run(client, process.execPath, [tsc, "-p", "tsconfig.json"])
  run(client, process.execPath, ["--disallow-code-generation-from-strings", "dist/main.js"])
  console.log("Offline TypeScript consumer passed")
} finally {
  rmSync(work, { recursive: true, force: true })
}
