// SPDX-License-Identifier: AGPL-3.0-only

import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdtemp, open, realpath, rm, unlink } from "node:fs/promises"
import { isAbsolute, join, sep } from "node:path"
import { createInterface } from "node:readline"
import type { Context, Hono } from "hono"
import type { PoolClient } from "pg"
import { z } from "zod"
import { authorize, check, projectContext, recent, type Scope } from "./access.ts"
import { audit } from "./audit.ts"
import {
  empty,
  found,
  hash,
  id,
  jsonBody,
  key,
  name,
  Problem,
  page,
  paging,
  params,
  requireAccess,
} from "./common.ts"
import { transaction } from "./database.ts"
import type { Endpoints, Options } from "./http.ts"
import { command, type Mutation, receipts } from "./receipts.ts"
import type { ProjectReader } from "./v1.ts"

const maxBytes = 16 * 1024 * 1024
const format = "RSVOL001"
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const absolute = z.string().refine(isAbsolute)
const configuration = z.strictObject({
  sandboxd: absolute,
  projects: z
    .array(
      z.strictObject({
        projectId: id,
        vault: absolute,
        scratch: absolute,
        keyFile: absolute,
        target: z.strictObject({ id, origin: z.string(), tokenFile: absolute }).optional(),
      }),
    )
    .min(1)
    .max(256),
})
const restoreBody = z.strictObject({
  targetId: id,
  name: name.refine((value) => Buffer.byteLength(value) <= 120),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})
type Restore = z.infer<typeof restoreBody>
type Config = z.infer<typeof configuration>["projects"][number]
type Vault = Config & { sandboxd: string; verifyRoots(): Promise<void> }
type TransferOptions = Options & { transfersFile?: string }
type Source = "capture" | "upload"
interface Backup {
  backupId: string
  volumeId: string
  source: Source
  size: number
  sha256: string
  createdAt: Date
}
const columns = `backup_id::text AS "backupId", volume_id AS "volumeId", source,
  size_bytes AS size, sha256, created_at AS "createdAt"`
const describe = (backup: Backup) => ({ ...backup, format, verified: true, cutover: false })

// Reject special files and symlinks. A concurrent growth must not allow
// an unbounded allocation or bypass the declared length.
async function readPrivate(file: string, limit: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > limit)
      throw new Problem(503, "vault_unavailable")
    const data = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Problem(503, "vault_unavailable")
    return data.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function token(file: string) {
  const value = (await readPrivate(file, 128)).toString("utf8").trim()
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Problem(503, "target_unavailable")
  return value
}

async function directory(path: string) {
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.mode & 0o077) throw new Problem(503, "vault_unavailable")
  return [await realpath(path), stat.dev, stat.ino] as const
}

function validOrigin(value: string) {
  const url = new URL(value)
  return (
    url.origin === value &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "127.0.0.1" && Boolean(url.port)))
  )
}

async function loadVaults(options: TransferOptions) {
  const result = new Map<string, Vault>()
  const file = options.transfersFile ?? process.env.SANDBOX_TRANSFERS_FILE
  if (file === undefined) return result
  try {
    const config = configuration.parse(JSON.parse((await readPrivate(file, 1 << 20)).toString("utf8")))
    const executable = await lstat(config.sandboxd)
    if (!executable.isFile() || executable.mode & 0o022 || !(executable.mode & 0o111)) throw new Error()
    const roots: string[] = []
    const privateFiles = new Set<string>()
    const secrets: string[] = []
    const origins = new Set([options.origin])
    for (const reader of options.readers?.values() ?? []) {
      if (!validOrigin(reader.origin) || origins.has(reader.origin)) throw new Error()
      origins.add(reader.origin)
    }
    for (const p of config.projects) {
      if (result.has(p.projectId)) throw new Error()
      const inspect = () => Promise.all([directory(p.vault), directory(p.scratch)])
      const initial = await inspect()
      for (const [root] of initial) {
        if (
          roots.some(
            (other) => root === other || root.startsWith(other + sep) || other.startsWith(root + sep),
          )
        )
          throw new Error()
        roots.push(root)
      }
      for (const path of [p.keyFile, ...(p.target ? [p.target.tokenFile] : [])]) {
        const info = await lstat(path)
        const identity = [info.dev, info.ino].join("/")
        if (!info.isFile() || info.mode & 0o077 || info.size > 128 || privateFiles.has(identity))
          throw new Error()
        privateFiles.add(identity)
        secrets.push(await realpath(path))
      }
      if (p.target) {
        if (!validOrigin(p.target.origin) || origins.has(p.target.origin)) throw new Error()
        origins.add(p.target.origin)
      }
      result.set(p.projectId, {
        ...p,
        sandboxd: config.sandboxd,
        async verifyRoots() {
          try {
            if (JSON.stringify(await inspect()) !== JSON.stringify(initial)) throw new Error()
          } catch {
            throw new Problem(503, "vault_unavailable")
          }
        },
      })
    }
    if (secrets.some((file) => roots.some((root) => file.startsWith(root + sep)))) throw new Error()
    return result
  } catch {
    throw new Error("Invalid private transfer configuration")
  }
}

function objectPath(vault: Vault, backupId: string) {
  return join(vault.vault, `${z.uuid().parse(backupId)}.rsvol`)
}
async function readObject(vault: Vault, backup: Backup) {
  await vault.verifyRoots()
  const data = await readPrivate(objectPath(vault, backup.backupId), maxBytes).catch(() => {
    throw new Problem(503, "vault_unavailable")
  })
  if (data.length !== backup.size || digest(data) !== backup.sha256)
    throw new Problem(409, "integrity_failure")
  return data
}

// A non-replacing link publishes a fully synced, read-only object. A crash
// before SQL commit can leave only an unreferenced encrypted object.
async function publish(vault: Vault, backup: Backup, data: Uint8Array) {
  await vault.verifyRoots()
  const path = objectPath(vault, backup.backupId)
  const pending = join(vault.vault, `.${randomUUID()}`)
  const handle = await open(pending, "wx", 0o600)
  try {
    try {
      await handle.writeFile(data)
      await handle.chmod(0o400)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await link(pending, path)
  } finally {
    await unlink(pending)
  }
  const dir = await open(vault.vault, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await dir.sync()
  } finally {
    await dir.close()
  }
  await readObject(vault, backup)
}

async function bounded(message: Request | Response, limit: number, signal: AbortSignal) {
  const length = message.headers.get("content-length")
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await message.body?.cancel().catch(() => {})
    throw new Problem(413, "too_large")
  }
  if (!message.body) throw new Problem(400, "missing_body")
  const reader = message.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    // Reserve a fixed maximum, independent of the number of stream chunks.
    const data = Buffer.alloc(length === null ? limit : Number(length))
    let size = 0
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      signal.throwIfAborted()
      if (next.done) break
      if (size + next.value.length > data.length) throw new Problem(413, "too_large")
      data.set(next.value, size)
      size += next.value.length
    }
    if (length !== null && Number(length) !== size) throw new Problem(400, "invalid_length")
    return data.subarray(0, size)
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
  }
}

type Bytes = Buffer<ArrayBuffer>
async function capture(reader: ProjectReader, volumeId: string, signal: AbortSignal) {
  const response = await fetch(`${reader.origin}/v1/volumes/${encodeURIComponent(volumeId)}/export`, {
    headers: { Authorization: `Bearer ${reader.token}`, "Accept-Encoding": "identity" },
    signal,
    redirect: "error",
  }).catch(() => {
    throw new Problem(503, "reader_unavailable")
  })
  if (response.status !== 200 || response.headers.get("content-type") !== "application/octet-stream") {
    await response.body?.cancel()
    throw new Problem(502, "export_failed")
  }
  return bounded(response, maxBytes, signal)
}

const restored = z.object({
  id: z.string().regex(/^vol_[0-9a-f]{32}$/),
  state: z.literal("stopped"),
  name,
})
interface RestoreResult {
  remoteOperationId: string | null
  restoredVolumeId: string | null
  failure: "target_rejected" | "target_conflict" | null
}
async function importCopy(
  target: ProjectReader,
  data: Bytes,
  volumeName: string,
  operationKey: string,
  signal: AbortSignal,
): Promise<RestoreResult> {
  const headers = { Authorization: `Bearer ${target.token}`, Origin: target.origin }
  const url = new URL("/v1/volumes/import", target.origin)
  url.searchParams.set("name", volumeName)
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal,
    body: data,
    headers: { ...headers, "Idempotency-Key": operationKey, "Content-Type": "application/octet-stream" },
  })
  const read = async (reply: Response) =>
    JSON.parse((await bounded(reply, 65536, signal)).toString("utf8")) as unknown
  if (response.status !== 201) {
    const result = z.object({ error: z.object({ code: id }) }).safeParse(await read(response))
    if (
      result.success &&
      [400, 409, 413, 422].includes(response.status) &&
      !["pending", "unknown_outcome"].includes(result.data.error.code)
    ) {
      return {
        failure: response.status === 409 ? "target_conflict" : "target_rejected",
        restoredVolumeId: null,
        remoteOperationId: null,
      }
    }
    throw new Problem(503, "unknown_outcome")
  }
  const operation = z
    .string()
    .regex(/^op_[0-9a-f]{32}$/)
    .parse(response.headers.get("x-operation-id"))
  const volume = restored.parse(await read(response))
  if (volume.name !== volumeName) throw new Problem(503, "unknown_outcome")
  const get = async (path: string) => {
    const reply = await fetch(target.origin + path, { headers, redirect: "error", signal })
    if (reply.status !== 200) {
      await reply.body?.cancel()
      throw new Problem(503, "unknown_outcome")
    }
    return read(reply)
  }
  z.object({
    id: z.literal(operation),
    resourceId: z.literal(volume.id),
    action: z.literal("volume.import"),
    state: z.literal("succeeded"),
  }).parse(await get(`/v1/operations/${operation}`))
  const live = restored.parse(await get(`/v1/volumes/${volume.id}`))
  if (live.id !== volume.id || live.name !== volumeName) throw new Problem(503, "unknown_outcome")
  return { remoteOperationId: operation, restoredVolumeId: volume.id, failure: null }
}

// Delegate all archive authentication, limits, path checks and EOF handling
// to the standalone importer. No Docker credentials, job calls or shared data.
async function verify(vault: Vault, data: Bytes, signal: AbortSignal) {
  if (data.length < 70 || data.subarray(0, 8).toString("utf8") !== format)
    throw new Problem(422, "invalid_archive")
  await vault.verifyRoots()
  signal.throwIfAborted()
  const root = await mkdtemp(join(vault.scratch, "verify-"))
  const location = join(root, "data")
  try {
    const child = spawn(
      vault.sandboxd,
      [
        "-listen",
        "127.0.0.1:0",
        "-data",
        location,
        "-key-file",
        vault.keyFile,
        "-volumes",
        "1",
        "-volume-bytes",
        String(maxBytes),
      ],
      { cwd: root, env: { HOME: root, TMPDIR: root, PATH: "" }, stdio: ["ignore", "ignore", "pipe"] },
    )
    const closed = new Promise<void>((done) => child.once("close", () => done()))
    const lines = createInterface({ input: child.stderr })
    try {
      const origin = await new Promise<string>((resolve, reject) => {
        const fail = () => reject(new Problem(503, "verifier_unavailable"))
        child.once("error", fail)
        child.once("exit", fail)
        signal.addEventListener("abort", fail, { once: true })
        if (signal.aborted) fail()
        lines.on("line", (line) => {
          const match = /\bOpen (http:\/\/127\.0\.0\.1:\d+)\b/.exec(line)
          if (match?.[1]) resolve(match[1])
        })
      })
      const target = { origin, token: await token(join(location, "admin.token")) }
      const outcome = await importCopy(target, data, "verification", randomUUID(), signal)
      if (outcome.failure) throw new Problem(422, "invalid_archive")
    } finally {
      child.kill("SIGTERM")
      const timeout = setTimeout(() => child.kill("SIGKILL"), 2000)
      await closed
      clearTimeout(timeout)
      lines.close()
    }
  } catch (error) {
    if (error instanceof Problem && error.code === "invalid_archive") throw error
    throw new Problem(503, "verifier_unavailable")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function backupFor(db: PoolClient, s: Scope, volumeId: string, backupId: string) {
  const { rows } = await db.query<Backup>(
    `SELECT ${columns} FROM cp_transfer_backups
    WHERE project_id=$1 AND volume_id=$2 AND backup_id=$3`,
    [s.projectId, volumeId, backupId],
  )
  return found(rows[0])
}

async function history(db: PoolClient, s: Scope, volumeId: string, request: Request) {
  const { cursor, limit } = paging.extend({ cursor: z.uuid().optional() }).parse(params(request))
  const { rows } = await db.query<Backup>(
    `SELECT ${columns} FROM cp_transfer_backups
    WHERE project_id=$1 AND volume_id=$2 AND ($3::uuid IS NULL OR seq < (
      SELECT seq FROM cp_transfer_backups WHERE project_id=$1 AND volume_id=$2 AND backup_id=$3
    )) ORDER BY seq DESC LIMIT $4`,
    [s.projectId, volumeId, cursor ?? null, limit + 1],
  )
  return page(rows.map(describe), limit, (b) => b.backupId)
}

// The shared receipt reader scopes ordinary operations to developer grants.
// Backup assignments are independent, including for the same human actor.
export async function transferReceipts(
  db: PoolClient,
  s: Scope,
  operationId?: string,
  operationKey?: string,
) {
  const result = await receipts(db, s, operationId, operationKey)
  const items = "items" in result ? result.items : [result]
  const ids = items.filter((item) => item.action.startsWith("transfer.")).map((item) => item.id)
  if (!ids.length) return result
  const allowed = new Map<string, { finished: Date | null; failure: string | null }>()
  if (s.actor.kind === "user" && s.actor.recent && s.roles.includes("data-admin")) {
    const { rows } = await db.query<{ id: string; finished: Date | null; failure: string | null }>(
      `
      SELECT r.operation_id AS id,o.finished_at AS finished,o.failure
      FROM cp_receipts r JOIN cp_transfer_backups b
      ON b.project_id=r.project_id AND r.resource_id=b.backup_id::text
      LEFT JOIN cp_transfer_restores o ON o.operation_id=r.operation_id
      WHERE r.project_id=$1 AND r.credential_id=$2 AND r.operation_id=ANY($3::text[])
        AND b.volume_id=ANY($4::text[])`,
      [s.projectId, s.actor.credentialId, ids, s.backupIds],
    )
    for (const row of rows) allowed.set(row.id, row)
  }
  const visible = items
    .filter((r) => !r.action.startsWith("transfer.") || allowed.has(r.id))
    .map((item) => {
      if (item.action !== "transfer.restore") return item
      const outcome = allowed.get(item.id)
      if (!outcome?.finished) return { ...item, state: "running", finishedAt: undefined }
      return {
        ...item,
        state: outcome.failure ? "failed" : "succeeded",
        finishedAt: outcome.finished,
        ...(outcome.failure ? { error: outcome.failure } : {}),
      }
    })
  return "items" in result ? { items: visible } : found(visible[0])
}

type Action = "list" | Source | "export" | "restore" | "cutover"
function record(
  db: PoolClient,
  s: Scope,
  action: string,
  resourceId: string,
  operationId: string,
  result: "denied" | "accepted" | "completed",
  reason?: string,
) {
  return audit(db, {
    organizationId: s.organizationId,
    projectId: s.projectId,
    actorId: s.actor.actorId,
    delegation: s.actor.credentialId,
    policyVersion: s.version,
    resourceId,
    operationId,
    action,
    result,
    ...(reason ? { reason } : {}),
  })
}

function session(options: TransferOptions, identify: Endpoints["identify"], c: Context, action: Action) {
  const request = c.req.raw
  const project = id.parse(c.req.param("project"))
  const volumeId = id.parse(c.req.param("volume"))
  const writing = action !== "list"
  const stop = new AbortController()
  const signal = AbortSignal.any([
    stop.signal,
    request.signal,
    AbortSignal.timeout(30000),
    ...(options.shutdown ? [options.shutdown] : []),
  ])
  let version: string | undefined
  async function run<T>(task: (db: PoolClient, s: Scope) => Promise<T>, lock = writing) {
    const result = await transaction(
      options.pool,
      async (db) => {
        // The initial write checks Origin and CSRF. Periodic read-only checks
        // must not try to acquire a session row lock in a read-only transaction.
        const actor = await identify(db, request, lock)
        const s = await authorize(db, actor, projectContext(request, actor, project), lock)
        try {
          check(s, "backups:export")
          recent(s.actor)
          requireAccess(s.roles.includes("data-admin") && s.backupIds.includes(volumeId))
          requireAccess(!version || s.authzVersion === version)
          version = s.authzVersion
        } catch (error) {
          if (!lock || !(error instanceof Problem)) throw error
          await record(db, s, `transfer.${action}`, s.projectId, randomUUID(), "denied", error.code)
          return error
        }
        signal.throwIfAborted()
        return { value: await task(db, s) }
      },
      !lock,
    )
    if (result instanceof Problem) throw result
    return result.value
  }
  function execute(
    db: PoolClient,
    s: Scope,
    body: unknown,
    apply: (operationId: string) => Promise<Mutation>,
  ) {
    return command(db, s.actor, s, s.organizationId, request, `transfer.${action}`, body, apply)
  }
  function watch(release: () => void) {
    let checking = false
    const timer = setInterval(async () => {
      if (checking) return
      checking = true
      const timeout = setTimeout(() => stop.abort(), 2500)
      try {
        await run(async () => undefined, false)
      } catch {
        stop.abort()
      } finally {
        clearTimeout(timeout)
        checking = false
      }
    }, 1000)
    const clear = () => {
      clearInterval(timer)
      release()
    }
    if (signal.aborted) clear()
    else signal.addEventListener("abort", clear, { once: true })
  }
  return { project, volumeId, request, signal, run, execute, watch, close: () => stop.abort() }
}
type Session = ReturnType<typeof session>

async function storeBackup(
  ctx: Session,
  vault: Vault,
  source: Source,
  reader: ProjectReader | undefined,
) {
  const { request, signal, volumeId, run, execute } = ctx
  let archive: Bytes | undefined
  if (source === "upload") {
    if (
      request.headers.get("content-type")?.toLowerCase() !== "application/octet-stream" ||
      request.headers.has("content-encoding")
    )
      throw new Problem(415, "archive_required")
    archive = await bounded(request, maxBytes, signal)
  } else empty.parse(await jsonBody(request))
  const intent = archive ? { size: archive.length, sha256: digest(archive) } : {}
  const operationKey = hash(key.parse(request.headers.get("idempotency-key")))
  const verificationId = randomUUID()
  const verification = `transfer.${source}.verify`
  const prior = await run(async (db, s) => {
    const duplicate = await db.query(
      "SELECT 1 FROM cp_receipts WHERE credential_id=$1 AND key_hash=$2",
      [s.actor.credentialId, operationKey],
    )
    if (duplicate.rowCount)
      return execute(db, s, intent, async () => {
        throw new Problem(409, "key_conflict")
      })
    // Record the request before contacting an external archive source or
    // materializing plaintext in the isolated verifier.
    await record(db, s, verification, volumeId, verificationId, "accepted")
  })
  const reply = async (receipt: Response) => {
    const metadata = (await receipt.json()) as Record<string, unknown>
    return Response.json({ ...metadata, volumeId }, { status: receipt.status, headers: receipt.headers })
  }
  if (prior) return reply(prior)
  let data: Bytes
  try {
    if (!archive && !reader) throw new Problem(503, "reader_unavailable")
    data = archive ?? (await capture(found(reader), volumeId, signal))
    await verify(vault, data, signal)
  } catch (error) {
    if (!signal.aborted) {
      const reason = error instanceof Problem ? error.code : "verification_failed"
      await run((db, s) => record(db, s, verification, volumeId, verificationId, "denied", reason))
    }
    throw error
  }
  return reply(
    await run(async (db, s) => {
      await record(db, s, verification, volumeId, verificationId, "completed")
      return execute(db, s, intent, async () => {
        const backup: Backup = {
          backupId: randomUUID(),
          volumeId,
          source,
          size: data.length,
          sha256: digest(data),
          createdAt: new Date(),
        }
        await publish(vault, backup, data)
        signal.throwIfAborted()
        const { rows } = await db.query<Backup>(
          `INSERT INTO cp_transfer_backups
      (backup_id,project_id,volume_id,source,size_bytes,sha256) VALUES ($1,$2,$3,$4,$5,$6)
      RETURNING ${columns}`,
          [backup.backupId, s.projectId, volumeId, source, data.length, backup.sha256],
        )
        // Generic volumeId receipts are developer-scoped. Transfer receipts are
        // looked up by immutable backup ID and authorized against backupIds.
        const { volumeId: _, ...value } = describe(found(rows[0]))
        return { resourceId: backup.backupId, status: 201, value }
      })
    }),
  )
}

async function exportBackup(ctx: Session, vault: Vault, backup: Backup) {
  const data = await readObject(vault, backup)
  const receipt = await ctx.run(async (db, s) => {
    const response = await ctx.execute(db, s, {}, async () => ({
      resourceId: backup.backupId,
      value: { backupId: backup.backupId, sha256: backup.sha256 },
    }))
    if (response.headers.has("idempotency-replayed"))
      await record(
        db,
        s,
        "transfer.export.replay",
        backup.backupId,
        found(response.headers.get("x-operation-id")),
        "completed",
      )
    return response
  })
  const headers = new Headers(receipt.headers)
  headers.set("Content-Type", "application/octet-stream")
  headers.set("Content-Length", String(data.length))
  headers.set("Content-Disposition", `attachment; filename="${backup.backupId}.rsvol"`)
  headers.set("X-Sandbox-SHA256", backup.sha256)
  let offset = 0
  let delivered = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctx.signal.addEventListener(
        "abort",
        () => {
          if (!delivered) controller.error(new Error("Transfer ended"))
        },
        { once: true },
      )
    },
    pull(controller) {
      ctx.signal.throwIfAborted()
      const chunk = data.subarray(offset, offset + 65536)
      offset += chunk.length
      controller.enqueue(chunk)
      if (offset === data.length) {
        delivered = true
        controller.close()
        ctx.close()
      }
    },
    cancel() {
      delivered = true
      ctx.close()
    },
  })
  return new Response(stream, { headers })
}

async function completed(db: PoolClient, operationId: string) {
  const { rows } = await db.query<RestoreResult>(
    `SELECT restored_volume_id AS "restoredVolumeId",
    remote_operation_id AS "remoteOperationId",failure FROM cp_transfer_restores WHERE operation_id=$1`,
    [operationId],
  )
  return rows[0]
}

async function restore(ctx: Session, vault: Vault, backup: Backup, body: Restore) {
  const target = vault.target
  if (!target) throw new Problem(503, "target_unavailable")
  if (target.id !== body.targetId) throw new Problem(404, "not_found")
  if (backup.sha256 !== body.sha256) throw new Problem(412, "digest_mismatch")
  const credential = await token(target.tokenFile).catch(() => {
    throw new Problem(503, "target_unavailable")
  })
  const data = await readObject(vault, backup)
  // Commit admission and the audit intent before the external effect. Bind
  // retries to this exact destination and credential without persisting either.
  const intent = { ...body, binding: hash(JSON.stringify([target.origin, hash(credential)])) }
  const { receipt, operationId, targetKey, prior } = await ctx.run(async (db, s) => {
    const receipt = await ctx.execute(db, s, intent, async () => ({
      status: 202,
      resourceId: backup.backupId,
      value: { backupId: backup.backupId, targetId: target.id },
    }))
    const operationId = found(receipt.headers.get("x-operation-id"))
    // A fresh login changes the control credential. Keep the target key
    // stable for the same actor, project and original recovery request.
    const targetKey = hash(
      JSON.stringify([
        "transfer.restore",
        s.projectId,
        s.actor.actorId,
        ctx.volumeId,
        backup.backupId,
        key.parse(ctx.request.headers.get("idempotency-key")),
      ]),
    )
    return { receipt, operationId, targetKey, prior: await completed(db, operationId) }
  })
  const finish = (result: RestoreResult) => {
    if (result.failure)
      throw new Problem(result.failure === "target_conflict" ? 409 : 422, result.failure)
    return Response.json(
      {
        ...body,
        operationId,
        backupId: backup.backupId,
        restoredVolumeId: result.restoredVolumeId,
        verified: true,
        cutover: false,
      },
      { status: 201, headers: receipt.headers },
    )
  }
  if (prior) return finish(prior)
  const result = await importCopy(
    { origin: target.origin, token: credential },
    data,
    body.name,
    targetKey,
    ctx.signal,
  ).catch(() => {
    throw new Problem(503, "unknown_outcome")
  })
  const confirmed = await ctx
    .run(async (db, s) => {
      // The project lock serializes concurrent acknowledgements of one import.
      const existing = await completed(db, operationId)
      if (existing) return existing
      await db.query(
        `INSERT INTO cp_transfer_restores(operation_id,restored_volume_id,remote_operation_id,failure)
      VALUES ($1,$2,$3,$4)`,
        [operationId, result.restoredVolumeId, result.remoteOperationId, result.failure],
      )
      await record(
        db,
        s,
        "transfer.restore",
        backup.backupId,
        operationId,
        result.failure ? "denied" : "completed",
        result.failure ?? "verified",
      )
      return result
    })
    .catch(() => {
      throw new Problem(503, "unknown_outcome")
    })
  return finish(confirmed)
}

export async function mountTransfers(
  app: Hono,
  options: TransferOptions,
  { base, identify }: Pick<Endpoints, "base" | "identify">,
) {
  const vaults = await loadVaults(options)
  const root = `${base}/transfers/:volume`
  let active = 0
  const route = (action: Action) => async (c: Context) => {
    const ctx = session(options, identify, c, action)
    const { volumeId, project, request } = ctx
    const reader = options.readers?.get(project)
    const vault = vaults.get(project)
    await ctx.run(async () => undefined)
    if (!vault) throw new Problem(503, "vault_unavailable")
    await vault.verifyRoots()
    if (action === "list") {
      const entries = await ctx.run((db, s) => history(db, s, volumeId, request))
      return Response.json({
        ...entries,
        maxBytes,
        canCapture: !!reader,
        cutover: false,
        ...(vault.target ? { targetId: vault.target.id } : {}),
      })
    }
    if (new URL(request.url).search) throw new Problem(400, "invalid_request")
    if (!key.safeParse(request.headers.get("idempotency-key")).success)
      throw new Problem(400, "invalid_key")
    if (active >= 2) throw new Problem(429, "busy")
    active++
    ctx.watch(() => {
      active--
    })
    let streaming = false
    try {
      if (action === "upload" || action === "capture")
        return await storeBackup(ctx, vault, action, reader)
      const backupId = z.uuid().parse(c.req.param("backup"))
      const backup = await ctx.run((db, s) => backupFor(db, s, volumeId, backupId))
      const input = await jsonBody(request)
      if (action === "restore") return await restore(ctx, vault, backup, restoreBody.parse(input))
      empty.parse(input)
      if (action === "cutover") {
        await ctx.run((db, s) =>
          record(db, s, "transfer.cutover", backupId, randomUUID(), "denied", "writer_unavailable"),
        )
        throw new Problem(409, "writer_unavailable")
      }
      const download = await exportBackup(ctx, vault, backup)
      streaming = true
      return download
    } finally {
      if (!streaming) ctx.close()
    }
  }
  app.get(root, route("list"))
  app.put(root, route("upload"))
  app.post(`${root}/capture`, route("capture"))
  for (const action of ["export", "restore", "cutover"] as const)
    app.post(`${root}/:backup/${action}`, route(action))
}
