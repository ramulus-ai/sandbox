// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import * as oidc from "openid-client"
import type { Pool, PoolClient } from "pg"
import { z } from "zod"
import { challengeCookie, cookie, sessionCookie } from "./access.ts"
import { audit } from "./audit.ts"
import { hash, Problem, params, requireAccess, secret, subject } from "./common.ts"
import { transaction } from "./database.ts"

export interface IdentityProvider {
  issuer: string
  name: string
  configuration: () => Promise<oidc.Configuration>
}

export function https(value: string) {
  const u = new URL(value)
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash)
    throw new Error("HTTPS endpoint required")
  return u
}

export function provider(
  issuer: string,
  name: string,
  clientId: string,
  clientSecret: string,
): IdentityProvider {
  const url = https(issuer)
  if (!clientId || !clientSecret || !name) throw new Error("Incomplete OIDC configuration")
  let pending: Promise<oidc.Configuration> | undefined
  const discover = async () => {
    const config = await oidc.discovery(
      url,
      clientId,
      clientSecret,
      oidc.ClientSecretBasic(clientSecret),
      {
        timeout: 5,
        execute: [oidc.enableNonRepudiationChecks],
      },
    )
    const metadata = config.serverMetadata()
    if (metadata.issuer !== issuer) throw new Error("Unexpected issuer")
    for (const endpoint of [
      metadata.authorization_endpoint,
      metadata.token_endpoint,
      metadata.jwks_uri,
    ]) {
      if (!endpoint || new URL(endpoint).protocol !== "https:")
        throw new Error("Invalid identity provider endpoint")
    }
    config.timeout = 5
    return config
  }
  return {
    issuer,
    name,
    configuration: () =>
      (pending ??= discover().catch((error) => {
        pending = undefined
        throw error
      })),
  }
}

const redirectPath = "/auth/oidc/callback"
const cookieHeader = (key: string, value: string, seconds: number) =>
  `${key}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`
export const clearSession = cookieHeader(sessionCookie, "", 0)

async function configured(provider: IdentityProvider) {
  try {
    return await provider.configuration()
  } catch {
    throw new Problem(503, "identity_unavailable")
  }
}

export async function startLogin(
  pool: Pool,
  provider: IdentityProvider,
  origin: string,
  request: Request,
) {
  const { reauth } = z.strictObject({ reauth: z.literal("1").optional() }).parse(params(request))
  if (request.headers.has("authorization")) throw new Problem(400, "ambiguous_identity")
  const config = await configured(provider)
  const state = oidc.randomState()
  const binding = secret()
  const nonce = oidc.randomNonce()
  const verifier = oidc.randomPKCECodeVerifier()
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: origin + redirectPath,
    scope: "openid",
    response_type: "code",
    state,
    nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    ...(reauth ? { max_age: "0", prompt: "login" } : { max_age: "900" }),
  })
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(783611241)")
    await db.query("DELETE FROM cp_challenges WHERE expires_at<=clock_timestamp()")
    const { rowCount } = await db.query(
      `INSERT INTO cp_challenges
      (state_hash,binding_hash,issuer,verifier,nonce,reauthenticate,expires_at)
      SELECT $1,$2,$3,$4,$5,$6,clock_timestamp()+interval '5 minutes'
      WHERE (SELECT count(*) FROM cp_challenges)<1024`,
      [hash(state), hash(binding), provider.issuer, verifier, nonce, !!reauth],
    )
    if (!rowCount) throw new Problem(429, "too_many_challenges")
  })
  return new Response(null, {
    status: 303,
    headers: { Location: url.href, "Set-Cookie": cookieHeader(challengeCookie, binding, 300) },
  })
}

const groupsSchema = z.array(subject).max(256)
const claims = z.object({
  sub: subject,
  iss: z.string(),
  groups: groupsSchema.default([]),
  exp: z.number().int().positive(),
  auth_time: z.number().int().positive(),
})

async function createSession(
  db: PoolClient,
  identity: z.infer<typeof claims>,
  token: string,
  prior: string | undefined,
) {
  const { iss, sub, auth_time, exp } = identity
  await db.query(
    `INSERT INTO cp_directory (issuer,subject,enabled) VALUES ($1,$2,true)
    ON CONFLICT(issuer,subject) DO NOTHING`,
    [iss, sub],
  )
  const { rows } = await db.query<{ enabled: boolean; allowed_groups: string[] | null }>(
    `SELECT enabled,allowed_groups
      FROM cp_directory WHERE issuer=$1 AND subject=$2 FOR UPDATE`,
    [iss, sub],
  )
  const user = rows[0]
  requireAccess(user?.enabled)
  const allowed = user.allowed_groups
  const groups = [
    ...new Set(identity.groups.filter((g) => allowed === null || allowed.includes(g))),
  ].sort()
  // A fresh assertion that loses group membership also retires stale browser sessions.
  await db.query(
    `DELETE FROM cp_sessions WHERE token_hash=$1 OR expires_at<=clock_timestamp()
    OR (issuer=$2 AND subject=$3 AND NOT groups <@ $4::text[])`,
    [prior ? hash(prior) : null, iss, sub, groups],
  )
  const { rows: session } = await db.query<{ ttl: number }>(
    `INSERT INTO cp_sessions
    (token_hash,credential_id,issuer,subject,groups,authenticated_at,expires_at)
    SELECT $1,$2,$3,$4,$5,to_timestamp($6),least(to_timestamp($7),clock_timestamp()+interval '15 minutes')
    WHERE to_timestamp($7)>clock_timestamp() AND to_timestamp($6)<=clock_timestamp()+interval '30 seconds'
    RETURNING floor(extract(epoch FROM expires_at-clock_timestamp()))::int AS ttl`,
    [hash(token), randomUUID(), iss, sub, groups, auth_time, exp],
  )
  const ttl = session[0]?.ttl
  if (!ttl || ttl < 1) throw new Problem(401, "login_failed")
  return ttl
}

export async function finishLogin(
  pool: Pool,
  provider: IdentityProvider,
  origin: string,
  request: Request,
) {
  const url = new URL(request.url)
  const { state } = params(request)
  const binding = cookie(request, challengeCookie)
  if (
    url.pathname !== redirectPath ||
    url.host !== new URL(origin).host ||
    request.headers.has("authorization") ||
    !state ||
    state.length > 256 ||
    !binding
  )
    throw new Problem(400, "invalid_callback")
  // Consume before exchanging the code, even when the IdP or token validation fails.
  const { rows } = await pool.query<{ verifier: string; nonce: string; reauthenticate: boolean }>(
    `DELETE FROM cp_challenges
    WHERE state_hash=$1 AND binding_hash=$2 AND issuer=$3 AND expires_at>clock_timestamp()
    RETURNING verifier,nonce,reauthenticate`,
    [hash(state), hash(binding), provider.issuer],
  )
  const pending = rows[0]
  if (!pending) throw new Problem(401, "invalid_challenge")
  const config = await configured(provider)
  let identity: z.infer<typeof claims>
  try {
    const tokens = await oidc.authorizationCodeGrant(
      config,
      new URL(origin + redirectPath + url.search),
      {
        pkceCodeVerifier: pending.verifier,
        expectedNonce: pending.nonce,
        expectedState: state,
        idTokenExpected: true,
        maxAge: pending.reauthenticate ? 0 : 900,
      },
    )
    identity = claims.parse(tokens.claims())
    if (identity.iss !== provider.issuer) throw new Error("Unexpected issuer")
  } catch {
    throw new Problem(401, "login_failed")
  }
  const token = secret()
  const ttl = await transaction(pool, (db) =>
    createSession(db, identity, token, cookie(request, sessionCookie)),
  )
  const headers = new Headers({ Location: "/" })
  headers.append("Set-Cookie", cookieHeader(challengeCookie, "", 0))
  headers.append("Set-Cookie", cookieHeader(sessionCookie, token, ttl))
  return new Response(null, { status: 303, headers })
}

// Operator-only directory feed. A sync may narrow the groups in an assertion,
// but cannot grant a group the provider did not sign. Force a new login on change.
export async function syncDirectory(db: PoolClient, input: unknown) {
  const row = z
    .strictObject({
      issuer: z.string(),
      subject,
      enabled: z.boolean(),
      groups: groupsSchema,
      revision: z.string().regex(/^[1-9]\d{0,17}$/),
    })
    .parse(input)
  https(row.issuer)
  const result = await db.query(
    `INSERT INTO cp_directory(issuer,subject,enabled,allowed_groups,revision)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (issuer,subject) DO UPDATE SET
    enabled=excluded.enabled,allowed_groups=excluded.allowed_groups,revision=excluded.revision
    WHERE cp_directory.revision<excluded.revision OR cp_directory.allowed_groups IS NULL`,
    [row.issuer, row.subject, row.enabled, row.groups, row.revision],
  )
  if (!result.rowCount) throw new Problem(409, "stale_directory_revision")
  await db.query("DELETE FROM cp_sessions WHERE issuer=$1 AND subject=$2", [row.issuer, row.subject])
  const organizations = await db.query<{ organization_id: string }>(
    "SELECT organization_id FROM cp_organizations WHERE issuer=$1",
    [row.issuer],
  )
  const operationId = randomUUID()
  for (const org of organizations.rows) {
    await audit(db, {
      actorId: "directory",
      delegation: "operator",
      organizationId: org.organization_id,
      action: "directory.sync",
      resourceId: hash(JSON.stringify([row.issuer, row.subject])),
      policyVersion: row.revision,
      operationId,
      reason: row.enabled ? "synchronized" : "disabled",
    })
  }
}
