// SPDX-License-Identifier: Apache-2.0

import { challengeSchema, deliverySchema, pendingSchema, pollRequest } from "@sandbox/contracts"
import { APIError, body, delay, type Endpoint, Transport, timeout } from "./transport.js"

export async function pairDevice(
  signal: AbortSignal,
  display: (code: string, expiresAt: string) => void,
  options: Endpoint = {},
): Promise<string> {
  const connection = new Transport(
    "",
    {
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    },
    () => {},
  )
  try {
    const challenge = await connection.request(
      "/v1/pairing/start",
      {
        anonymous: true,
        method: "POST",
        data: "{}",
        signal,
      },
      (response) => {
        if (response.status !== 201) throw new APIError(502, "invalid_challenge")
        return body(response, challengeSchema)
      },
    )
    signal.throwIfAborted()
    const remaining = Math.min(300000, Date.parse(challenge.expiresAt) - Date.now())
    if (remaining <= 0) throw new APIError(410, "pairing_expired")
    const deadline = timeout(signal, remaining)
    try {
      display(challenge.code, challenge.expiresAt)
      const data = JSON.stringify(pollRequest.parse({ verifier: challenge.verifier }))
      for (;;) {
        await delay(2000, deadline.signal)
        if (Date.now() >= Date.parse(challenge.expiresAt)) throw new APIError(410, "pairing_expired")
        const token = await connection.request(
          "/v1/pairing/poll",
          {
            anonymous: true,
            method: "POST",
            data,
            signal: deadline.signal,
          },
          async (response) => {
            if (response.status === 200) return (await body(response, deliverySchema)).token
            if (response.status !== 202) throw new APIError(502, "invalid_response")
            await body(response, pendingSchema)
            return undefined
          },
        )
        deadline.signal.throwIfAborted()
        if (token) return token
      }
    } catch (e) {
      if (!signal.aborted && deadline.signal.aborted) throw new APIError(410, "pairing_expired")
      throw e
    } finally {
      deadline.clear()
    }
  } finally {
    connection.close()
  }
}
