// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test, vi } from "vitest"
import { z } from "zod/mini"
import { teamClient } from "./api.ts"
import { verifyCopy } from "./Transfers.tsx"

test("upload and receipt reconciliation keep the original key and carry only assigned project credentials", async () => {
  const track = vi.fn()
  const body = new Blob(["payload"])
  const send = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(Error("disconnected"))
    .mockResolvedValueOnce(Response.json({ id: "done" }))
  const api = teamClient(
    { fetch: send },
    { authenticated: true, providers: [], csrfToken: "fixture" },
    vi.fn(),
    "p",
    track,
  )
  const key = "sandbox-test-001"
  await expect(api("transfers/v", z.unknown(), { body, method: "PUT", key })).rejects.toMatchObject({
    code: "unknown_outcome",
    key,
  })
  expect(track).toHaveBeenCalledExactlyOnceWith(key, true)
  await api("transfers/v", z.object({ id: z.string() }), { body, method: "PUT", key })
  expect(track).toHaveBeenLastCalledWith(key, false)
  for (const [url, init] of send.mock.calls) {
    expect(url).toBe("/v2/projects/p/transfers/v")
    const headers = new Headers(init?.headers)
    expect(headers.get("Idempotency-Key")).toBe(key)
    expect(headers.get("X-CSRF-Token")).toBe("fixture")
    expect(headers.has("Authorization")).toBe(false)
    expect(init).toMatchObject({
      credentials: "same-origin",
      mode: "same-origin",
      method: "PUT",
      body,
      redirect: "error",
    })
  }
})
test("a damaged download cannot be used as a verified recovery copy", async () => {
  const blob = new Blob(["abc"])
  const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  await verifyCopy(blob, hash, 3)
  await expect(verifyCopy(blob, hash, 5)).rejects.toMatchObject({ code: "checksumMismatch" })
  await expect(verifyCopy(new Blob(["cab"]), hash, 3)).rejects.toMatchObject({
    code: "checksumMismatch",
  })
})
