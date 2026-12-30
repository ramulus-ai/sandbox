// SPDX-License-Identifier: Apache-2.0

// Black-box checks for the built public SDK. See conformance/README.md.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import {
  APIError,
  admit,
  newKey,
  pairDevice,
  SandboxClient,
  TerminalDecoder,
  Unconfirmed,
} from "../sdk/typescript/dist/index.js"

const [profile, mode] = process.argv.slice(2)
const current = profile === "current"
const online = mode === "online"
const fresh = { force: true }
let stage = "configuration"
const check = (condition, description) => assert.ok(condition, description)

async function probe(name, run) {
  stage = name
  const result = await run()
  console.log("PASS", name)
  return result
}

async function rejects(request, status, code) {
  try {
    await request
  } catch (error) {
    if (error instanceof APIError && error.status === status && error.code === code) return
    throw error
  }
  assert.fail(`expected HTTP ${status}`)
}

// Have the kernel choose an unused loopback port. Discard daemon output, including
// paths to private files. Never read a database or use a server-internal API.
async function local(binary) {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-ts-"))
  const child = spawn(binary, ["-listen", "127.0.0.1:0", "-data", join(dir, "data")], {
    stdio: ["ignore", "ignore", "pipe"],
  })
  const closed = new Promise((resolve) => child.once("close", resolve))
  const lines = createInterface({ input: child.stderr })
  async function stop() {
    if (child.exitCode === null) child.kill("SIGTERM")
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000)
    try {
      await closed
    } finally {
      clearTimeout(timer)
      await rm(dir, { recursive: true, force: true })
    }
  }
  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const fail = () => reject(new Error("startup"))
      child.once("error", fail)
      child.once("exit", fail)
      AbortSignal.timeout(15000).addEventListener("abort", fail, { once: true })
      lines.on("line", (line) => {
        const match = line.match(/\bOpen (http:\/\/127\.0\.0\.1:\d+)\b/)
        if (match) resolve(match[1])
      })
    })
    return { baseUrl, tokenFile: join(dir, "data", "admin.token"), stop }
  } catch (error) {
    await stop()
    throw error
  }
}

async function endpoint() {
  const { SANDBOXD_TEST_BIN: binary, SANDBOX_URL: url, SANDBOX_TOKEN_FILE: tokenFile } = process.env
  if (binary && !url && !tokenFile) return local(binary)
  check(
    !binary && tokenFile && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url),
    "loopback and token file required",
  )
  return { baseUrl: url, tokenFile }
}

// Inject only a transport interruption. All admission, receipts and effects come
// from the real daemon. A missing status means the POST never left the client.
async function interrupt(baseUrl, token, submit, expectedStatus) {
  const key = newKey()
  let dropped = false
  const disconnected = new SandboxClient(token, {
    baseUrl,
    fetch: async (url, init) => {
      if (init.method !== "POST" || dropped) return fetch(url, init)
      if (expectedStatus) {
        const response = await fetch(url, init)
        if (response.status !== expectedStatus) return response
        await response.arrayBuffer()
      }
      dropped = true
      throw new TypeError("simulated transport interruption")
    },
  })
  try {
    const result = await admit((options) => submit(disconnected, options), { key })
    check(
      dropped && result.kind === "unknown" && result.key === key && !result.operationId,
      "lost response reported as definitive or identity changed",
    )
    return key
  } finally {
    disconnected.close()
  }
}

async function recoverCreate(admin, baseUrl, token) {
  const submit = (client, options) => client.create("editor", options)
  const missing = await interrupt(baseUrl, token, submit)
  check((await admin.recover({ key: missing }, { timeoutMs: 300 })) === undefined, "false receipt")
  check(!(await admin.volumes(fresh)).length, "unexpected retry")
  const key = await interrupt(baseUrl, token, submit, 201)
  const receipt = await admin.recover({ key }, { timeoutMs: 5000 })
  check(receipt?.action === "volume.create" && receipt.state === "succeeded", "missing receipt")
  const { resourceId: id } = receipt
  check((await admin.operation(receipt.id, fresh)).resourceId === id, "operation mismatch")
  check((await admin.create("editor", { key })).id === id, "replay changed volume")
  await rejects(admin.create("different", { key }), 409, "key_conflict")
  const volumes = await admin.volumes(fresh)
  check(volumes.length === 1 && volumes[0].id === id, "duplicate volume")
  return id
}

async function lostCredential(admin, baseUrl, token, id) {
  const issue = (client, options) => client.issue("one-time", 300, id, options)
  const key = await interrupt(baseUrl, token, issue, 201)
  const receipt = await admin.recover({ key }, { timeoutMs: 5000 })
  check(receipt?.action === "credential.issue" && receipt.state === "succeeded", "missing issue receipt")
  await rejects(issue(admin, { key }), 409, "token_already_issued")
  const records = await admin.credentials(fresh)
  check(records.length === 1 && records[0].id === receipt.resourceId, "duplicate credential")
  check((await admin.revoke(receipt.resourceId)).revoked, "lost credential remained active")
}

const path = "src/note + λ.txt"
const blob = (value) => new Blob([value])
async function files(client, id) {
  await client.upload(id, path, blob("original"))
  check(
    (await client.files(id, fresh)).some((file) => file.path === path),
    "missing legacy file",
  )
  check((await client.download(id, path)).size === 8, "legacy size")
  const edited = blob("edited\n")
  if (current) {
    const initial = await client.readFile(id, path)
    check((await initial.blob.text()) === "original", "revision read after legacy upload")
    const key = newKey()
    const saved = await client.writeFile(id, path, edited, initial.etag, { key })
    check(saved.etag !== initial.etag, "edit retained the old revision")
    const replay = await client.writeFile(id, path, edited, initial.etag, { key })
    check(replay.etag === saved.etag, "replayed revision changed")
    await rejects(client.writeFile(id, path, edited, saved.etag, { key }), 409, "key_conflict")
    await rejects(client.writeFile(id, path, blob("stale"), initial.etag), 412, "precondition_failed")
    await rejects(client.writeFile(id, path, blob("occupied"), null), 412, "precondition_failed")
    const created = await client.writeFile(id, "new.txt", blob("created"), null)
    check((await client.readFile(id, "new.txt")).etag === created.etag, "create-only tag mismatch")
  } else {
    await rejects(client.readFile(id, path), 501, "unsupported")
    await rejects(client.writeFile(id, path, edited, null), 501, "unsupported")
    check((await (await client.download(id, path)).text()) === "original", "unsafe fallback")
    await client.upload(id, path, edited)
  }
  check((await (await client.download(id, path)).text()) === "edited\n", "legacy read after edit")
}

async function pair(admin, baseUrl, id) {
  const { promise: approval, resolve } = Promise.withResolvers()
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
  const delivery = pairDevice(signal, (code) => resolve(admin.approve(code, "workbench", 300, id)), {
    baseUrl,
  })
  try {
    const [token, credential] = await Promise.all([delivery, approval])
    check(credential.volumeId === id && !credential.revoked, "approval scope")
    return {
      device: new SandboxClient(token, { baseUrl }),
      credential,
      interruptTask: (intent) =>
        interrupt(baseUrl, token, (client, options) => client.run(intent, options), 202),
    }
  } finally {
    controller.abort()
  }
}

async function scoped(device, credential, id, other) {
  const info = await device.info()
  check(!info.admin && info.volumeId === id && info.credentialId === credential.id, "device identity")
  const volumes = await device.volumes(fresh)
  check(volumes.length === 1 && volumes[0].id === id, "scope visibility")
  await rejects(device.volume(other, fresh), 404, "not_found")
  await rejects(device.credentials(fresh), 403, "forbidden")
  await rejects(device.run({ command: ["true"] }), 403, "forbidden")
}

async function task(admin, device, id, interruptTask) {
  const intent = {
    volumeId: id,
    command: ["sh", "-ec", 'cat "$1"; printf "task\\n" >> "$1"; echo diagnostic >&2', "edit", path],
  }
  if (!online) {
    await rejects(device.run(intent), 503, "runner_unavailable")
    check((await admin.jobs(fresh)).length === 0, "offline admission")
    return
  }
  const revision = current ? await device.readFile(id, path) : undefined
  const key = await interruptTask(intent)
  const recovered = await device.recover({ key }, { timeoutMs: 5000 })
  const job = await device.run(intent, { key })
  check(recovered?.resourceId === job.id, "lost job not recovered")
  await rejects(device.run({ volumeId: id, command: ["true"] }, { key }), 409, "key_conflict")
  check((await device.run(intent, { key })).id === job.id, "duplicate task")
  const receipt = await device.byKey(key, fresh)
  check(receipt.id === job.operationId && receipt.resourceId === job.id, "job receipt mismatch")
  check((await admin.jobs(fresh)).length === 1, "more than one job admitted")
  const result = await admin.wait(job.id, { timeoutMs: 45000 })
  check(result.state === "succeeded" && result.exitCode === 0 && result.cleanup, "task completion")
  check(
    !result.truncated && result.stdout === "edited\n" && result.stderr === "diagnostic\n",
    "task streams",
  )
  if (revision) {
    await rejects(device.writeFile(id, path, blob("stale"), revision.etag), 412, "precondition_failed")
    const latest = await device.readFile(id, path)
    check(latest.etag !== revision.etag, "job did not invalidate revision")
    check((await latest.blob.text()) === "edited\ntask\n", "job output lost")
    await device.writeFile(id, path, blob("reloaded"), latest.etag)
  }
  const output = await device.download(id, path)
  check((await output.text()) === (current ? "reloaded" : "edited\ntask\n"), "post-task file")
}

async function taskOutcomes(admin) {
  const run = async (command, timeoutSeconds = 20) => {
    const { id } = await admin.run({ command, timeoutSeconds })
    const result = await admin.wait(id, { timeoutMs: 45000 })
    check(result.cleanup && result.timeoutSeconds === timeoutSeconds, "task limits or cleanup")
    return result
  }
  const args = await run(["printf", "<%s>", "", "中文", "$HOME"])
  check(args.state === "succeeded" && args.stdout === "<><中文><$HOME>", "literal argument handling")
  const failed = await run(["sh", "-c", "exit 17"])
  check(failed.state === "failed" && failed.exitCode === 17, "nonzero exit")
  const missing = await run(["/missing-ts-conformance-command"])
  check(missing.state === "failed" && missing.exitCode !== 0, "missing executable")
  const timed = await run(["sleep", "12"], 2)
  check(timed.state === "timed_out" && timed.error === "deadline_exceeded", "task deadline")
  const { outputBytes } = (await admin.info()).limits
  check(outputBytes > 0 && outputBytes <= 1048576, "unexpected output budget for test daemon")
  const full = await run(["sh", "-ec", 'yes x | head -c "$1"', "output", String(outputBytes + 1)])
  check(full.state === "succeeded" && full.truncated && full.stdout.length === outputBytes, "output cap")
}

async function readShell(client, job, cursor, expected) {
  const decoder = new TerminalDecoder(cursor)
  const signal = AbortSignal.timeout(12000)
  let text = ""
  for (;;) {
    const frame = await client.terminal(job, decoder.cursor, { signal })
    check(!frame.closed && !frame.truncated, "unexpected shell close or truncation")
    text += decoder.append(frame)
    check(expected.startsWith(text), "terminal bytes diverged")
    if (text === expected) return decoder.cursor
    await delay(100, undefined, { signal })
  }
}

async function terminal(admin, device, volumeId) {
  const { id } = await admin.run({ volumeId, command: ["sleep", "45"] })
  try {
    const key = newKey()
    const input = "value='resumed'; echo first\n"
    await device.writeTerminal(id, input, { key })
    await device.writeTerminal(id, input, { key })
    const cursor = await readShell(device, id, 0, "first\n")
    await admin.writeTerminal(id, 'echo "$value"\n')
    await readShell(admin, id, cursor, "resumed\n")
  } finally {
    await admin.cancel(id)
    const job = await admin.wait(id, { timeoutMs: 30000 })
    check(job.state === "canceled" && job.cleanup, "cancel or cleanup failed")
  }
}

async function exercise({ baseUrl, tokenFile }) {
  const token = (await readFile(tokenFile, "utf8")).trim()
  const admin = new SandboxClient(token, { baseUrl })
  try {
    await probe("fresh v1 daemon and expected capabilities", async () => {
      const started = performance.now()
      const info = await admin.info()
      check(info.version === "v1" && info.admin, "administrator required")
      check(
        info.runnerReady === online,
        `runner readiness differs from ${mode} mode after ${Math.round(performance.now() - started)} ms`,
      )
      check(info.features.includes("file-revisions") === current, "unexpected revision capability")
      check(
        info.features.includes("terminal") && info.features.includes("pairing"),
        "missing v1 features",
      )
      for (const list of ["volumes", "jobs", "credentials", "snapshots", "operations"]) {
        check((await admin[list](fresh)).length === 0, "use an empty disposable service")
      }
    })
    const id = await probe("lost response, key recovery, replay and conflict", () =>
      recoverCreate(admin, baseUrl, token),
    )
    const other = (await admin.create("private")).id
    await probe("lost issuance, one-time secret and revocation by receipt", () =>
      lostCredential(admin, baseUrl, token, id),
    )
    const { device, credential, interruptTask } = await probe("anonymous pairing and approval", () =>
      pair(admin, baseUrl, id),
    )
    try {
      await probe("device scope and denied requests", () => scoped(device, credential, id, other))
      await probe(current ? "legacy and conditional edits" : "legacy edit and no unsafe fallback", () =>
        files(device, id),
      )
      await probe(online ? "task replay, output, file and cleanup" : "offline task refusal", () =>
        task(admin, device, id, interruptTask),
      )
      if (online) {
        await probe("literal arguments, nonzero exit, missing command, timeout and truncation", () =>
          taskOutcomes(admin),
        )
        await probe("terminal input replay, cursor resume and cancellation", () =>
          terminal(admin, device, id),
        )
      }
      await probe("revocation and projection clearing", async () => {
        await device.volume(id, fresh)
        check(device.peek(["volume", id])?.id === id, "device projection missing")
        await admin.revoke(credential.id)
        await rejects(device.info(fresh), 401, "unauthorized")
        check(device.peek(["volume", id]) === undefined, "revoked projection retained")
        const records = await admin.credentials(fresh)
        check(
          records.some((entry) => entry.id === credential.id && entry.revoked),
          "revocation missing",
        )
      })
    } finally {
      device.close()
    }
    await probe("resource cleanup", async () => {
      for (const volume of [id, other]) {
        await admin.stop(volume)
        await admin.removeVolume(volume)
      }
      check((await admin.volumes(fresh)).length === 0, "volumes remain")
      const usage = await admin.usage(fresh)
      check(!usage.running && !usage.cleanupPending, "jobs remain")
    })
  } finally {
    admin.close()
  }
}

async function main() {
  check(
    process.argv.length === 4 && (current || profile === "baseline") && (online || mode === "offline"),
    "usage: node conformance/typescript.mjs baseline|current offline|online",
  )
  stage = "daemon startup"
  const server = await endpoint()
  try {
    await exercise(server)
  } finally {
    await server.stop?.()
  }
  console.log("PASS", profile, mode)
}

// Do not serialize thrown objects, credential-bearing values or server responses.
main().catch((error) => {
  const reason =
    error instanceof assert.AssertionError && !error.generatedMessage
      ? error.message
      : error instanceof APIError
        ? `HTTP ${error.status}`
        : error instanceof Unconfirmed
          ? "unconfirmed mutation"
          : "unexpected failure"
  console.error("FAIL", stage, reason)
  process.exitCode = 1
})
