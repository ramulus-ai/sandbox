// SPDX-License-Identifier: AGPL-3.0-only
// In-memory OIDC transport. All keys are generated here and discarded in-process.
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import type { Hono } from "hono"
import * as oidc from "openid-client"
import { challengeCookie, sessionCookie } from "../src/access.ts"
import { secret } from "../src/common.ts"

export const origin = "https://control.example"
export const issuer = "https://issuer.example"
const clientId = "sandbox-tests"
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

export function fixtureProvider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const config = new oidc.Configuration(
    {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/keys`,
      id_token_signing_alg_values_supported: ["RS256"],
    },
    clientId,
    secret(),
  )
  oidc.enableNonRepudiationChecks(config)
  let nonce = ""
  let challenge = ""
  let overrides: Record<string, unknown> = {}
  let wrongSignature = false
  config[oidc.customFetch] = async (url, options) => {
    if (url === `${issuer}/keys`)
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" }],
      })
    if (url !== `${issuer}/token`) throw new Error("Unexpected identity endpoint")
    const body = new URLSearchParams(String(options.body))
    if (
      body.get("redirect_uri") !== `${origin}/auth/oidc/callback` ||
      createHash("sha256")
        .update(body.get("code_verifier") ?? "")
        .digest("base64url") !== challenge
    ) {
      throw new Error("Invalid authorization code exchange")
    }
    const now = Math.floor(Date.now() / 1000)
    const header = encode({ alg: "RS256", kid: "fixture" })
    const payload = encode({
      iss: issuer,
      sub: "owner",
      aud: clientId,
      nonce,
      iat: now,
      auth_time: now,
      exp: now + 900,
      ...overrides,
    })
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), privateKey)
    if (wrongSignature) signature[0] = 255 - (signature[0] ?? 0)
    return Response.json({
      access_token: secret(),
      token_type: "Bearer",
      id_token: `${header}.${payload}.${signature.toString("base64url")}`,
    })
  }

  return {
    identity: { issuer, name: "Test", configuration: async () => config },
    async begin(app: Hono, claims: Record<string, unknown> = {}, badSignature = false) {
      overrides = claims
      wrongSignature = badSignature
      const result = await app.request(`${origin}/auth/oidc/start`)
      const url = new URL(result.headers.get("location") ?? "")
      if (
        url.searchParams.get("code_challenge_method") !== "S256" ||
        url.searchParams.get("response_type") !== "code"
      ) {
        throw new Error("Invalid login redirect")
      }
      nonce = url.searchParams.get("nonce") ?? ""
      challenge = url.searchParams.get("code_challenge") ?? ""
      const binding = result.headers.get("set-cookie")?.split(";")[0] ?? ""
      if (!binding.startsWith(`${challengeCookie}=`)) throw new Error("Missing challenge cookie")
      const path =
        origin +
        "/auth/oidc/callback?" +
        new URLSearchParams({ state: url.searchParams.get("state") ?? "", code: secret() })
      return (cookie = binding) => app.request(path, { headers: { cookie } })
    },
  }
}

export async function login(
  app: Hono,
  provider: ReturnType<typeof fixtureProvider>,
  claims: Record<string, unknown> = {},
) {
  const finish = await provider.begin(app, claims)
  const response = await finish()
  const session = response.headers.getSetCookie().find((value) => value.startsWith(`${sessionCookie}=`))
  if (response.status !== 303 || !session || !session.includes("Secure; HttpOnly; SameSite=Lax"))
    throw new Error("Login failed")
  const cookie = session.split(";")[0] ?? ""
  const info = await app.request(`${origin}/auth/session`, { headers: { cookie } })
  const value = (await info.json()) as { csrfToken: string; credentialId: string }
  return { cookie, origin, "X-CSRF-Token": value.csrfToken }
}
