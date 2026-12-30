// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SandboxClient } from "@sandbox/sdk"
import { expect, it } from "vitest"
import { pipeline } from "../src/ci.js"
import { restore, save } from "../src/ide.js"

const info = {
  version: "v1",
  image: "local",
  network: "none",
  isolation: "docker",
  credentialId: "dev",
  admin: false,
  runnerReady: true,
  features: ["jobs", "volumes", "snapshots", "files"],
  sourceUrl: "/source.tar.gz",
  backupConfigured: false,
  backupOnline: false,
  limits: {
    cpus: 1,
    memoryMB: 512,
    timeoutSeconds: 300,
    outputBytes: 65536,
    volumeBytes: 1073741824,
    concurrent: 2,
    volumes: 32,
  },
}
const createdAt = "2026-12-29T00:00:00Z"
const status = {
  id: "job",
  operationId: "op",
  image: "local",
  network: "none",
  cpus: 1,
  memoryMB: 128,
  timeoutSeconds: 30,
  state: "running",
  exitCode: -1,
  truncated: false,
  cleanup: false,
  createdAt,
  stdout: "",
  stderr: "",
}
const ok = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "X-Operation-Id": "op" } })

it("writes a private receipt first, resumes without another submission, and rejects clipped reports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-ci-"))
  const options = {
    out: join(dir, "report"),
    receipt: join(dir, "receipt"),
    signal: AbortSignal.timeout(5000),
  }
  const output = "Build passed\nArtifact: release-42\nChecks: syntax, release label\n"
  let requests = 0,
    truncated = false,
    intent: unknown,
    recorded = false
  const client = new SandboxClient("example", {
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/info") return ok(info)
      if (path === "/v1/jobs") {
        requests++
        intent = JSON.parse(String(init?.body))
        recorded =
          JSON.parse(await readFile(options.receipt, "utf8")).key ===
          new Headers(init?.headers).get("Idempotency-Key")
        return ok(status, 202)
      }
      if (path.includes("/by-key/"))
        return ok({ id: "op", action: "job.start", resourceId: "job", state: "succeeded", createdAt })
      return ok({ ...status, state: "succeeded", exitCode: 0, cleanup: true, stdout: output, truncated })
    },
  })
  try {
    expect(await pipeline(client, options)).toBe("job")
    expect(recorded).toBe(true)
    expect(intent).toMatchObject({
      cpus: 1,
      memoryMB: 128,
      timeoutSeconds: 30,
      command: [
        "sh",
        "-c",
        expect.stringContaining("release-42"),
        "ci",
        expect.stringContaining("release-%s"),
      ],
    })
    expect(await readFile(options.out, "utf8")).toBe(output)
    expect((await stat(options.receipt)).mode & 0o777).toBe(0o600)
    await expect(pipeline(client, { ...options, resume: true })).rejects.toMatchObject({
      code: "EEXIST",
    })
    truncated = true
    await expect(pipeline(client, { ...options, out: join(dir, "new"), resume: true })).rejects.toThrow(
      "Incomplete",
    )
    expect(requests).toBe(1)
  } finally {
    client.close()
    await rm(dir, { recursive: true, force: true })
  }
})
it("saves the Go example's UTF-8 draft and compares restored bytes on another client", async () => {
  let bytes = new Blob()
  const base = { id: "v", name: "ide-draft", state: "stopped", createdAt }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === "/v1/info") return ok(info)
    if (path === "/v1/volumes") return ok(base, 201)
    if (path.endsWith("/wake")) return ok({ ...base, state: "ready" })
    if (path.endsWith("/stop")) return ok(base)
    if (path.endsWith("/snapshots"))
      return ok({ id: "snap", volumeId: "v", createdAt, automatic: false }, 201)
    if (path.endsWith("/restore")) return ok({ ...base, id: "copy" }, 201)
    if (init?.method === "PUT" && init.body instanceof Blob) {
      bytes = init.body
      return ok({ path: "draft.txt", size: bytes.size })
    }
    return new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } })
  }
  const controller = new AbortController()
  const source = new SandboxClient("synthetic", { fetch })
  const { snapshotId } = await save(source, controller.signal)
  source.close()
  expect(await bytes.text()).toBe("Uncommitted edits\nSecond line with UTF-8 text ✓\n")
  const destination = new SandboxClient("synthetic", { fetch })
  try {
    expect(await restore(destination, snapshotId, controller.signal)).toEqual({
      bytes: bytes.size,
      id: "copy",
    })
    bytes = new Blob(["different"])
    await expect(restore(destination, snapshotId, controller.signal)).rejects.toThrow("Draft differs")
  } finally {
    destination.close()
  }
})
