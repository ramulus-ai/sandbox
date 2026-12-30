// SPDX-License-Identifier: Apache-2.0

import { open, readFile, unlink } from "node:fs/promises"
import { APIError, SandboxClient, Unconfirmed } from "@sandbox/sdk"

export async function connect() {
  const file = process.env.SANDBOX_TOKEN_FILE
  const token = process.env.SANDBOX_TOKEN || (file ? (await readFile(file, "utf8")).trim() : "")
  if (!token) throw new Error("Set SANDBOX_TOKEN_FILE or SANDBOX_TOKEN")
  const baseUrl = process.env.SANDBOX_URL
  return new SandboxClient(token, baseUrl ? { baseUrl } : {})
}

export async function saveNew(path: string, data: string) {
  const file = await open(path, "wx", 0o600)
  try {
    await file.writeFile(data, "utf8")
    await file.sync()
    await file.close()
  } catch (error) {
    await file.close().catch(() => {})
    await unlink(path).catch(() => {})
    throw error
  }
}

export function failed(error: unknown) {
  process.exitCode = 1
  if (error instanceof Unconfirmed) {
    console.error("Submission unresolved. Check the operation before retrying.", error.operationId ?? "")
  } else if (error instanceof APIError) {
    console.error("Sandbox request failed", error.status, error.code)
  } else {
    console.error("Example incomplete. Check flags, credentials, server status and local file access.")
  }
}
