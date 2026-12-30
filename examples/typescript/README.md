<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sandbox TypeScript examples

These Apache-2.0 Node 24 programs depend only on the public TypeScript SDK. They exercise the same disposable build and UTF-8 draft recovery workflows as the [Go CI](../ci/main.go) and [Go IDE](../ide/main.go) programs.

From the repository root with workspace dependencies installed, run the following commands.

```sh
pnpm --filter @sandbox/examples... build
pnpm --filter @sandbox/examples test
pnpm --filter @sandbox/examples check:consumer
```

The consumer check packs both public libraries, bundles the installed Zod dependency into a separate archive and installs exactly those three archives offline in a new temporary project. It compiles against the declarations with strict TypeScript and runs a synthetic fetch example with dynamic code generation disabled. It requires npm and pnpm and removes only its own temporary project.

## Run against your installation

Start your own trusted Sandbox following the [installation instructions](../../README.md). Set `SANDBOX_TOKEN_FILE` to a private device credential file or supply `SANDBOX_TOKEN` through a secure environment. Set `SANDBOX_URL` for an explicit server root. The default is loopback port 7460. Use a credential allowed to create disposable jobs for CI and new volumes for the IDE example.

```sh
node examples/typescript/dist/ci.js --receipt ci-receipt.json --out ci-report.txt
node examples/typescript/dist/ci.js --resume --receipt ci-receipt.json --out recovered.txt
node examples/typescript/dist/ci.js --job JOB_ID --out another-copy.txt
```

The pipeline records the endpoint, credential ID and submission key in a new private file before starting the job. Keep receipts and reports outside source control. Resume a lost submission using the original receipt. The resume path only issues reads. A report is written to a new private file after success, exit code zero, confirmed cleanup and complete output. Use unique filenames for new builds.

```sh
node examples/typescript/dist/ide.js
node examples/typescript/dist/ide.js --save-only
node examples/typescript/dist/ide.js --snapshot SNAPSHOT_ID
```

The IDE saves a draft in a new dedicated workspace, stops it and takes a snapshot. With conditional writes available it requires a new file. A fresh client restores into a new workspace and verifies every byte. The original, snapshot and recovered copy stay available for review. Use the last two commands on separate authorized clients to test a handoff.
