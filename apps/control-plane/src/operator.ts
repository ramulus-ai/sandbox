// SPDX-License-Identifier: AGPL-3.0-only
// Offline operator entry point. Never register these commands on a listener.
import { createPublicKey, verify } from "node:crypto"
import { constants, open } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { admission, SchedulerError, SchedulerTx, schedulerSchemaVersion } from "@sandbox/control"
import type { PoolClient } from "pg"
import { z } from "zod"
import { audit } from "./audit.ts"
import { hash, id, Problem } from "./common.ts"
import { connect, controlSchemaVersion, transaction } from "./database.ts"
import { publishLedger } from "./ledger-stream.ts"

const project = z.strictObject({ organizationId: id, projectId: id })
const projects = z
  .array(project)
  .min(1)
  .refine((list) => new Set(list.map((p) => p.projectId)).size === list.length)
const scope = z.strictObject({ poolId: id, projects })
const trust = z
  .strictObject({
    deploymentId: id,
    database: id,
    schema: id,
    operator: id,
    reviewer: id,
    reviewKey: z.base64(),
    allowed: scope,
  })
  .refine((t) => t.operator !== t.reviewer)
type Trust = z.infer<typeof trust>
type Scope = z.infer<typeof scope>

const sha256 = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const decimal = z.string().regex(/^(0|[1-9]\d{0,17})$/)
const generation = z.string().regex(/^[1-9]\d{0,18}$/)
const gate = z.enum(["admission", "capacity", "isolation", "storage", "recovery", "settlement"])
const approval = z.strictObject({
  validUntil: z.iso.datetime(),
  imageDigest: sha256,
  failureDomains: z
    .array(id)
    .min(2)
    .max(100)
    .refine((list) => new Set(list).size === list.length),
  isolationReview: id,
  storageReview: id,
  networkReview: id,
  previewReview: id,
  cacheReview: id,
  imageProvenance: id,
  keyRevocation: id,
  capacityDrill: id,
  failoverDrill: id,
  restoreDrill: id,
  settlementWindows: z.tuple([id, id]),
  signedOffBy: id,
  unresolvedBlockers: z.literal(0),
})
const instant = z.iso.datetime({ precision: 3 })
const duration = z.int().min(0).max(86400000)
const completion = z.strictObject({
  outcome: z.enum(["succeeded", "failed", "timed_out", "canceled", "interrupted"]),
  durationMs: duration.nullable(),
  executionStartedAt: instant.optional(),
  cleanupReceipt: id,
  cleanupMs: duration.optional(),
  destructionReceipt: id.optional(),
})
const attempt = { runId: id, attemptId: id, nodeId: id }
const storage = z.strictObject({ receipt: id, revokedThrough: decimal })
const restore = z.discriminatedUnion("result", [
  z.strictObject({
    result: z.literal("never_started"),
    inventoryReceipt: id,
    storage: storage.optional(),
  }),
  z.strictObject({
    result: z.literal("interrupted"),
    inventoryReceipt: id,
    storage: storage.optional(),
    cleanupReceipt: id,
    destructionReceipt: id.optional(),
  }),
])
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("freeze") }),
  z.strictObject({ action: z.literal("thaw") }),
  z.strictObject({ action: z.literal("pause"), gate }),
  z.strictObject({ action: z.literal("resume"), gate }),
  z.strictObject({ action: z.literal("review"), approval }),
  z.strictObject({ action: z.literal("withdraw") }),
  z.strictObject({ action: z.literal("attest-destruction"), ...attempt, receipt: id }),
  z.strictObject({
    action: z.literal("fence"),
    ...attempt,
    volumeId: id,
    generation,
    receipt: id,
    method: z.enum(["storage_revoked", "powered_off_unmounted"]),
  }),
  z.strictObject({ action: z.literal("resolve"), ...attempt, completion }),
  z.strictObject({
    action: z.literal("resolve-duration"),
    runId: id,
    attemptId: id.nullable(),
    nodeId: id.nullable(),
    startedAt: instant,
    durationMs: duration,
  }),
  z.strictObject({
    action: z.literal("reconcile-restore"),
    runId: id,
    volumeId: id.nullable(),
    proof: restore,
  }),
  z.strictObject({ action: z.literal("rejoin"), nodeId: id, bootId: id }),
])
type Command = z.infer<typeof command>
const request = z.strictObject({ scope, command, evidence: id, evidenceDigest: sha256 })
const operation = z.string().regex(/^operator_[a-f0-9]{64}$/)
const plan = request.extend({
  purpose: z.literal("sandbox.operator.v1"),
  decision: z.literal("I verified the scope, external evidence and requested change"),
  deploymentId: id,
  database: id,
  schema: id,
  operator: id,
  reviewer: id,
  operationId: operation,
  stateDigest: sha256,
  durationQuote: z
    .strictObject({
      releaseMicros: z.int().nonnegative(),
      cpuMicros: z.int().nonnegative(),
      memoryMicros: z.int().nonnegative(),
      computeMicros: z.int().nonnegative(),
    })
    .optional(),
  serverStartedAt: z.iso.datetime(),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
})
const ledger = z.strictObject({ scope, from: instant, split: instant, to: instant })
const status = z.strictObject({ scope, runId: id.optional() })
const receipt = z.strictObject({ scope, operationId: operation })
const outbox = z.strictObject({
  scope,
  source: z.enum(["scheduler", "audit"]),
  after: decimal.optional(),
  limit: z.int().min(1).max(100).optional(),
})

function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Problem(409, code)
}
function digest(value: unknown) {
  return `sha256:${hash(JSON.stringify(value))}`
}
function encode(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`
}

// Require lossless JSON. Reject duplicate properties (including escaped keys),
// numeric coercion, multiple documents and invalid UTF-8 before dispatch.
function parse(raw: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
  const value = JSON.parse(text)
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|[ \r\n\t]+/g, (token) =>
    token.startsWith('"') ? token : "",
  )
  check(JSON.stringify(value) === compact, "ambiguous_json")
  return value
}

const maxBytes = 262144
async function stdin() {
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    length += chunk.length
    check(length <= maxBytes, "input_too_large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function file(path: string, config: boolean) {
  check(isAbsolute(path), "absolute_path_required")
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    check(info.isFile() && info.size > 0 && info.size <= maxBytes, "invalid_file")
    if (config)
      check(
        (info.mode & 0o022) === 0 && (info.uid === 0 || info.uid === process.getuid?.()),
        "unsafe_trust_file",
      )
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

async function identity(db: PoolClient, t: Trust) {
  const { rows } = await db.query(
    "SELECT session_user AS login,current_user AS role,current_database() AS db",
  )
  check(
    rows[0].login === t.operator && rows[0].role === t.operator && rows[0].db === t.database,
    "operator_mismatch",
  )
  await db.query("SELECT set_config('search_path',quote_ident($1),true)", [t.schema])
  const result = await db.query(
    "SELECT current_schema() AS name,(SELECT max(version) FROM cp_migrations) AS cp,(SELECT max(version) FROM sc_schema) AS sc",
  )
  const row = result.rows[0]
  check(
    row.name === t.schema && row.cp === controlSchemaVersion && row.sc === schedulerSchemaVersion,
    "schema_mismatch",
  )
}

interface Project {
  projectId: string
  organizationId: string
  version: string
  paused: string[]
  approval: unknown
  imageDigest: string
  lastChange: string | null
}
interface Context {
  poolId: string
  frozen: boolean
  isolation: "hardware" | "dedicated"
  projects: Project[]
}

// Lock the pool before the projects, matching the scheduler. Pool operations
// require an exhaustive roster, including projects from other organizations.
async function context(
  db: PoolClient,
  t: Trust,
  s: Scope,
  wholePool: boolean,
  lock: boolean,
): Promise<Context> {
  const allowed = new Map(t.allowed.projects.map((p) => [p.projectId, p.organizationId]))
  check(
    s.poolId === t.allowed.poolId &&
      s.projects.every((p) => allowed.get(p.projectId) === p.organizationId),
    "outside_allowlist",
  )
  if (!wholePool) check(s.projects.length === 1, "single_project_required")
  const result = await db.query(
    `SELECT frozen,isolation FROM sc_pools WHERE pool_id=$1${lock ? " FOR NO KEY UPDATE" : ""}`,
    [s.poolId],
  )
  const pool = result.rows[0]
  check(pool, "scope_mismatch")
  const { rows } = await db.query<Project>(
    `SELECT p.project_id AS "projectId",c.organization_id AS "organizationId",c.authz_version AS version,
     p.paused,p.approval,p.policy->>'imageDigest' AS "imageDigest",
     (SELECT a.seq FROM cp_audit a WHERE a.project_id=p.project_id AND a.action LIKE 'operator.%' ORDER BY a.seq DESC LIMIT 1) AS "lastChange"
     FROM sc_projects p LEFT JOIN cp_projects c ON c.project_id=p.project_id
     AND c.organization_id=p.policy->>'organizationId' AND p.policy->>'poolId'=p.pool_id
     AND p.policy->>'projectId'=p.project_id AND p.policy->>'isolation'=$4
     WHERE p.pool_id=$1 AND ($2 OR p.project_id=ANY($3::text[])) ORDER BY p.project_id${lock ? " FOR UPDATE OF p" : ""}`,
    [s.poolId, wholePool, s.projects.map((p) => p.projectId), pool.isolation],
  )
  const selected = new Map(s.projects.map((p) => [p.projectId, p.organizationId]))
  check(
    rows.length === selected.size &&
      rows.every((row) => selected.get(row.projectId) === row.organizationId),
    "scope_mismatch",
  )
  return { poolId: s.poolId, frozen: pool.frozen, isolation: pool.isolation, projects: rows }
}

function first(ctx: Context) {
  const p = ctx.projects[0]
  check(p, "scope_mismatch")
  return p
}

interface Target {
  runId: string
  state: string
  revision: string
  volumeId: string | null
  currentGeneration: string | null
  head: string | null
  nodeId: string | null
  attemptId: string | null
  generation: string | null
  hasIntent: boolean
  closed: boolean
  fenced: boolean
  destroyed: boolean
}

async function run(db: PoolClient, p: Project, runId: string) {
  const result = await db.query<Target>(
    `SELECT r.run_id AS "runId",r.state,r.revision,r.volume_id AS "volumeId",
     v.generation AS "currentGeneration",v.head,r.node_id AS "nodeId",r.attempt_id AS "attemptId",
     a.generation,a.intent_at IS NOT NULL AS "hasIntent",a.closed_at IS NOT NULL AS closed,
     a.fence_receipt IS NOT NULL AS fenced,a.destruction_receipt IS NOT NULL AS destroyed
     FROM sc_runs r LEFT JOIN sc_attempts a ON a.attempt_id=r.attempt_id AND a.run_id=r.run_id
     LEFT JOIN sc_volumes v USING(project_id,volume_id) WHERE r.project_id=$1 AND r.run_id=$2`,
    [p.projectId, runId],
  )
  const target = result.rows[0]
  check(target, "target_mismatch")
  return target
}

async function state(db: PoolClient, t: Trust, ctx: Context, c: Command, now: number) {
  const p = first(ctx)
  const hardware = ctx.isolation === "hardware"
  if ("runId" in c) {
    const r = await run(db, p, c.runId)
    if (c.action === "resolve-duration") {
      check(r.attemptId === c.attemptId && r.nodeId === c.nodeId, "target_mismatch")
      return digest({ ctx, r })
    }
    check(!r.closed, "attempt_closed")
    if (c.action === "reconcile-restore") {
      check(ctx.frozen && r.state === "recovery" && !r.hasIntent, "invalid_recovery")
      check(
        r.volumeId === c.volumeId && Boolean(c.proof.storage) === Boolean(r.volumeId),
        "storage_proof_mismatch",
      )
      if (c.proof.storage)
        check(
          r.currentGeneration !== null &&
            BigInt(c.proof.storage.revokedThrough) >= BigInt(r.currentGeneration),
          "fence_mismatch",
        )
      if (c.proof.result === "interrupted")
        check(hardware === Boolean(c.proof.destructionReceipt), "destruction_proof_mismatch")
    } else {
      check(r.hasIntent && r.attemptId === c.attemptId && r.nodeId === c.nodeId, "target_mismatch")
      if (c.action === "fence") {
        check(
          !r.fenced &&
            r.volumeId === c.volumeId &&
            r.generation === c.generation &&
            r.currentGeneration === c.generation,
          "fence_mismatch",
        )
      } else if (c.action === "attest-destruction") {
        check(hardware && !r.destroyed, "destruction_proof_mismatch")
      } else {
        check(r.state === "recovery" && (!r.volumeId || r.fenced), "invalid_recovery")
        check(
          hardware === Boolean(c.completion.destructionReceipt) && (!hardware || r.destroyed),
          "destruction_proof_mismatch",
        )
      }
    }
    return digest({ ctx, r })
  }
  switch (c.action) {
    case "rejoin": {
      const result = await db.query(
        "SELECT state,revision,profile,inventory FROM sc_nodes WHERE pool_id=$1 AND node_id=$2",
        [ctx.poolId, c.nodeId],
      )
      const n = result.rows[0]
      check(
        n &&
          ["draining", "quarantined"].includes(n.state) &&
          n.inventory?.bootId === c.bootId &&
          n.inventory.attempts.length === 0,
        "rejoin_mismatch",
      )
      return digest({ ctx, node: n })
    }
    case "freeze":
    case "thaw":
      check(ctx.frozen !== (c.action === "freeze"), "already_set")
      break
    case "pause":
    case "resume":
      check(p.paused.includes(c.gate) !== (c.action === "pause"), "already_set")
      break
    case "withdraw":
      check(hardware && p.approval !== null, "no_approval")
      break
    case "review": {
      const policy = await new SchedulerTx(db).policy(p.projectId)
      check(hardware && policy && c.approval.signedOffBy === t.reviewer, "review_mismatch")
      admission(policy, [], c.approval, now)
      check(!p.approval || digest(approval.parse(p.approval)) !== digest(c.approval), "already_set")
      break
    }
  }
  return digest(ctx)
}

async function mutate(tx: SchedulerTx, ctx: Context, c: Command, evidence: string) {
  const { poolId } = ctx
  const { projectId } = first(ctx)
  switch (c.action) {
    case "freeze":
    case "thaw":
      return tx.freeze(poolId, c.action === "freeze", evidence)
    case "pause":
    case "resume":
      return tx.pause(projectId, c.gate, c.action === "pause", evidence)
    case "review":
      return tx.review(projectId, c.approval)
    case "withdraw":
      return tx.review(projectId, null)
    case "attest-destruction":
      return tx.attestDestruction(c.attemptId, c.receipt)
    case "fence":
      return tx.fence({
        projectId,
        volumeId: c.volumeId,
        generation: c.generation,
        attemptId: c.attemptId,
        method: c.method,
        receipt: c.receipt,
      })
    case "reconcile-restore": {
      const { proof } = c
      const extension = proof.storage ? { storage: proof.storage } : {}
      if (proof.result === "never_started") {
        return tx.reconcileRestore(projectId, c.runId, {
          result: proof.result,
          inventoryReceipt: proof.inventoryReceipt,
          ...extension,
        })
      }
      return tx.reconcileRestore(projectId, c.runId, {
        result: proof.result,
        inventoryReceipt: proof.inventoryReceipt,
        cleanupReceipt: proof.cleanupReceipt,
        ...extension,
        ...(proof.destructionReceipt ? { destructionReceipt: proof.destructionReceipt } : {}),
      })
    }
    case "resolve-duration":
      return tx.resolveDuration(projectId, c.runId, {
        startedAt: c.startedAt,
        durationMs: c.durationMs,
        evidence,
      })
    case "resolve": {
      const { outcome, durationMs, executionStartedAt, cleanupReceipt, cleanupMs, destructionReceipt } =
        c.completion
      return tx.resolve(c.attemptId, {
        outcome,
        durationMs,
        cleanupReceipt,
        ...(executionStartedAt ? { executionStartedAt } : {}),
        ...(cleanupMs !== undefined ? { cleanupMs } : {}),
        ...(destructionReceipt ? { destructionReceipt } : {}),
      })
    }
    case "rejoin":
      return tx.rejoin(c.nodeId, evidence)
  }
}

const lifetime = 600000
type Request = z.infer<typeof request>
type Plan = z.infer<typeof plan>

async function prepare(db: PoolClient, t: Trust, input: Request, signed?: Plan) {
  const { scope: s, command: c, evidence, evidenceDigest } = input
  // Serialize evidence reuse even if two plans name different projects.
  const operationId = `operator_${hash(JSON.stringify([t.deploymentId, evidence]))}`
  if (signed) await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [operationId])
  const prior = await db.query("SELECT 1 FROM cp_audit WHERE operation_id=$1 LIMIT 1", [operationId])
  check(!prior.rowCount, "evidence_already_used")
  const wholePool = ["freeze", "thaw", "rejoin"].includes(c.action)
  const ctx = await context(db, t, s, wholePool, Boolean(signed))
  const clock = (
    await db.query<{ now: Date; started: Date; replica: boolean }>(
      "SELECT clock_timestamp() AS now,pg_postmaster_start_time() AS started,pg_is_in_recovery() AS replica",
    )
  ).rows[0]
  check(clock && !clock.replica, "writable_primary_required")
  const now = clock.now
  const issue = signed ? Date.parse(signed.issuedAt) : +now
  check(issue <= +now && issue + lifetime > +now, "expired_plan")
  const prepared = plan.parse({
    purpose: "sandbox.operator.v1",
    decision: "I verified the scope, external evidence and requested change",
    scope: s,
    command: c,
    evidence,
    evidenceDigest,
    operationId,
    operator: t.operator,
    reviewer: t.reviewer,
    deploymentId: t.deploymentId,
    database: t.database,
    schema: t.schema,
    serverStartedAt: clock.started.toISOString(),
    issuedAt: new Date(issue).toISOString(),
    expiresAt: new Date(issue + lifetime).toISOString(),
    stateDigest: await state(db, t, ctx, c, +now),
    ...(c.action === "resolve-duration" && {
      durationQuote: await new SchedulerTx(db).durationQuote(first(ctx).projectId, c.runId, c),
    }),
  })
  if (!signed) return prepared
  check(encode(prepared) === encode(signed), "stale_plan")
  await mutate(new SchedulerTx(db), ctx, c, evidence)
  const resourceId =
    "attemptId" in c
      ? (c.attemptId ?? c.runId)
      : "runId" in c
        ? c.runId
        : "nodeId" in c
          ? c.nodeId
          : wholePool
            ? ctx.poolId
            : first(ctx).projectId
  const planDigest = `sha256:${hash(encode(signed))}`
  const reason = JSON.stringify({
    evidence,
    evidenceDigest,
    planDigest,
    ...("gate" in c ? { gate: c.gate } : {}),
  })
  for (const p of ctx.projects) {
    await audit(db, {
      projectId: p.projectId,
      organizationId: p.organizationId,
      policyVersion: p.version,
      actorId: t.operator,
      delegation: t.reviewer,
      action: `operator.${c.action}`,
      operationId,
      resourceId,
      reason,
    })
  }
  return {
    operationId,
    planDigest,
    action: c.action,
    auditedProjects: ctx.projects.length,
    result: "completed",
  }
}

// SchedulerTx.outbox() leases deliveries across projects. Inspection must
// leave delivery IDs, retry windows and acknowledgement state untouched.
async function inspect(db: PoolClient, t: Trust, mode: string, value: unknown) {
  if (mode === "ledger") {
    const { scope, from, split, to } = ledger.parse(value)
    const p = first(await context(db, t, scope, false, false))
    const { rows } = await db.query<{ instant: Date }>("SELECT transaction_timestamp() AS instant")
    const snapshot = await new SchedulerTx(db).settlement(p.projectId, from, split, to)
    return {
      format: "sandbox.ledger.v1",
      deploymentId: t.deploymentId,
      organizationId: p.organizationId,
      projectId: p.projectId,
      poolId: scope.poolId,
      readAt: rows[0]?.instant.toISOString(),
      ...snapshot,
    }
  }
  if (mode === "outbox") {
    const input = outbox.parse(value)
    const p = first(await context(db, t, input.scope, false, false))
    const limit = input.limit ?? 50
    const scheduler = input.source === "scheduler"
    const query = scheduler
      ? `SELECT seq,entity,resource_id AS "resourceId",revision,kind,created_at AS "createdAt",retry_at AS "retryAt",
       CASE WHEN retry_at>clock_timestamp() THEN 'leased' ELSE 'due' END AS state
       FROM sc_events WHERE project_id=$1 AND delivered_at IS NULL AND seq>$2 ORDER BY seq LIMIT $3`
      : `SELECT d.seq,a.id,a.action,d.queued_at AS "queuedAt" FROM cp_delivery d JOIN cp_audit a USING(seq)
       WHERE a.project_id=$1 AND d.seq>$2 ORDER BY d.seq LIMIT $3`
    const { rows } = await db.query(query, [p.projectId, input.after ?? "0", limit + 1])
    return {
      source: input.source,
      items: rows.slice(0, limit),
      ...(rows.length > limit ? { nextAfter: rows[limit - 1].seq } : {}),
    }
  }
  if (mode === "receipt") {
    const input = receipt.parse(value)
    const p = first(await context(db, t, input.scope, false, false))
    const { rows } = await db.query(
      `SELECT operation_id AS "operationId",actor_id AS operator,delegation AS reviewer,action,resource_id AS "resourceId",
       created_at AS "createdAt",result,reason::jsonb AS evidence FROM cp_audit
       WHERE project_id=$1 AND operation_id=$2 AND action LIKE 'operator.%'`,
      [p.projectId, input.operationId],
    )
    check(rows.length === 1, "receipt_unconfirmed")
    return rows[0]
  }
  const input = status.parse(value)
  const ctx = await context(db, t, input.scope, false, false)
  const p = first(ctx)
  return {
    poolId: ctx.poolId,
    frozen: ctx.frozen,
    isolation: ctx.isolation,
    projectId: p.projectId,
    paused: p.paused,
    imageDigest: p.imageDigest,
    approvalDigest: p.approval ? digest(p.approval) : null,
    ...(input.runId ? { run: await run(db, p, input.runId) } : {}),
  }
}

async function main() {
  const [mode, path] = process.argv.slice(2)
  check(
    mode &&
      ["status", "outbox", "receipt", "ledger", "ledger-stream", "plan", "apply"].includes(mode) &&
      process.argv.length === (mode === "apply" || mode === "ledger-stream" ? 4 : 3),
    "invalid_arguments",
  )
  const config = process.env.SANDBOX_OPERATOR_TRUST_FILE
  const url = process.env.SANDBOX_OPERATOR_DATABASE_URL
  check(config && url, "missing_operator_configuration")
  const t = trust.parse(parse(await file(config, true)))
  const key = createPublicKey({ key: Buffer.from(t.reviewKey, "base64"), format: "der", type: "spki" })
  check(
    key.asymmetricKeyType === "ed25519" &&
      key.export({ format: "der", type: "spki" }).toString("base64") === t.reviewKey,
    "invalid_review_key",
  )
  const raw = await stdin()
  const value = parse(raw)
  let signed: Plan | undefined
  if (mode === "apply") {
    check(path, "missing_signature")
    const signature = await file(path, false)
    check(signature.length === 64 && verify(null, raw, key, signature), "unverified_plan")
    signed = plan.parse(value)
    check(Buffer.from(encode(signed)).equals(raw), "noncanonical_plan")
  }
  const candidate = mode === "plan" ? request.parse(value) : undefined
  const pool = connect(url)
  try {
    if (mode === "ledger-stream") {
      check(path && path !== "-", "invalid_arguments")
      const { scope, from, split, to } = ledger.parse(value)
      const summary = await publishLedger(path, (write) =>
        transaction(
          pool,
          async (db) => {
            await identity(db, t)
            const { organizationId, projectId } = first(await context(db, t, scope, false, false))
            const origin = {
              format: "sandbox.ledger.v2",
              deploymentId: t.deploymentId,
              organizationId,
              projectId,
              poolId: scope.poolId,
            }
            return new SchedulerTx(db).streamSettlement(projectId, from, split, to, {
              header: (readAt, windows) => write([{ ...origin, readAt, windows }]),
              batch: write,
            })
          },
          true,
        ),
      )
      process.stdout.write(`${JSON.stringify(summary)}\n`)
      return
    }
    const result = await transaction(
      pool,
      async (db) => {
        await identity(db, t)
        if (signed) return prepare(db, t, signed, signed)
        if (candidate) return prepare(db, t, candidate)
        return inspect(db, t, mode, value)
      },
      mode !== "apply",
    )
    const output = mode === "ledger" ? `${JSON.stringify(result)}\n` : encode(result)
    if (mode === "ledger")
      check(Buffer.byteLength(output) <= 32 * 1024 * 1024, "ledger_export_too_large")
    if (mode === "plan") check(Buffer.byteLength(output) <= maxBytes, "plan_too_large")
    process.stdout.write(output)
  } finally {
    await pool.end()
  }
}

if (import.meta.main)
  main().catch((error) => {
    const code =
      error instanceof Problem || error instanceof SchedulerError
        ? error.code
        : error instanceof z.ZodError || error instanceof SyntaxError
          ? "invalid_input"
          : "operator_unavailable"
    process.stderr.write(`${JSON.stringify({ error: code })}\n`)
    process.exitCode = 1
  })
