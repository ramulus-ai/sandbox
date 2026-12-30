// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  appendFile,
  cp,
  mkdir,
  open,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Pool, type PoolClient } from "pg"

const host = "127.0.0.1"
const user = "sandbox_drill"
const database = "postgres"

async function freePort() {
  const socket = createServer()
  socket.listen(0, host)
  await once(socket, "listening")
  const address = socket.address()
  assert(address && typeof address === "object")
  socket.close()
  await once(socket, "close")
  return address.port
}

async function until(label: string, check: () => Promise<boolean>) {
  const deadline = performance.now() + 20000
  do {
    if (await check()) return
    await delay(50)
  } while (performance.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

// pg-pool can resolve end() after dropping its idle list but before the
// clients finish closing their sockets. Wait for each remove event before
// signalling this drill's database. Still surface real connection failures.
export function monitorPoolShutdown(pool: Pool) {
  const clients = new Set<PoolClient>()
  pool.on("connect", (client) => clients.add(client))
  pool.on("remove", (client) => clients.delete(client))
  return async () => {
    await pool.end()
    if (clients.size) await until("database client shutdown", async () => clients.size === 0)
  }
}

type Role = "audit" | "primary" | "standby" | "restored"
type Instance = { role: Role; pool: Pool; port: number; stop: (crash?: boolean) => Promise<void> }

// Every process is our direct child. No service manager, external DSN, existing
// data directory, socket directory or PID read from disk is a shutdown target.
export async function clusters(root: string, bin: string) {
  const password = randomBytes(32).toString("hex")
  const env = {
    PATH: process.env.PATH,
    LC_ALL: "C",
    HOME: root,
    TMPDIR: root,
    PGPASSFILE: join(root, "passfile"),
  }
  const base = join(root, "base")
  const archive = join(root, "wal")
  await mkdir(archive)
  await writeFile(env.PGPASSFILE, `${host}:*:replication:${user}:${password}\n`, { mode: 0o600 })
  const initial = join(root, "password")
  await writeFile(initial, `${password}\n`, { mode: 0o600 })
  execFileSync(
    join(bin, "initdb"),
    [
      "-D",
      base,
      "-U",
      user,
      "--locale=C",
      "--encoding=UTF8",
      "--auth-local=reject",
      "--auth-host=scram-sha-256",
      `--pwfile=${initial}`,
    ],
    { env, timeout: 30000 },
  )
  await unlink(initial)
  await writeFile(
    join(base, "pg_hba.conf"),
    [
      `host ${database} ${user} ${host}/32 scram-sha-256`,
      `host replication ${user} ${host}/32 scram-sha-256`,
      "",
    ].join("\n"),
  )
  await appendFile(
    join(base, "postgresql.conf"),
    `
listen_addresses = '127.0.0.1'
unix_socket_directories = ''
shared_buffers = '16MB'
wal_level = replica
hot_standby = on
archive_mode = on
archive_command = 'test ! -e ../wal/%f && cp %p ../wal/%f.tmp && mv ../wal/%f.tmp ../wal/%f'
log_min_error_statement = panic
log_parameter_max_length_on_error = 0
`,
  )
  const live = new Set<Instance>()
  let connectionFailure: Error | undefined

  async function archiveThrough(pool: Pool, point: string) {
    const result = await pool.query(
      "SELECT pg_walfile_name($1::pg_lsn) AS file, pg_size_bytes(current_setting('wal_segment_size')) AS bytes",
      [point],
    )
    const { file, bytes } = result.rows[0]
    await pool.query("SELECT pg_switch_wal()")
    await until("archive segment", async () => {
      const segment = await stat(join(archive, file)).catch(() => null)
      return segment?.size === Number(bytes)
    })
    console.log(JSON.stringify({ step: "archived", point, file }))
  }

  async function start(role: Role, upstream?: Instance) {
    const dir = join(root, role)
    await cp(base, dir, { recursive: true, errorOnExist: true, force: false })
    const port = await freePort()
    const config = join(dir, "postgresql.conf")
    if (role === "audit") {
      await appendFile(config, "archive_mode = off\n")
      await appendFile(
        join(dir, "pg_hba.conf"),
        "host postgres drill_writer 127.0.0.1/32 scram-sha-256\n",
      )
    } else if (role === "primary") {
      await appendFile(
        config,
        "synchronous_standby_names = 'drill'\nsynchronous_commit = remote_apply\n",
      )
    } else if (role === "standby") {
      assert(upstream && live.has(upstream))
      await appendFile(
        config,
        `primary_conninfo = 'host=${host} port=${upstream.port} user=${user} application_name=drill sslmode=disable'\n`,
      )
      await writeFile(join(dir, "standby.signal"), "")
    } else {
      assert([...live].every((i) => i.role === "audit"))
      await appendFile(
        config,
        `
archive_mode = off
restore_command = 'cp ../wal/%f %p'
recovery_target_timeline = '2'
recovery_target_name = 'reconciled'
recovery_target_action = 'promote'
`,
      )
      await writeFile(join(dir, "recovery.signal"), "")
    }
    const log = await open(join(root, `${role}.log`), "wx", 0o600)
    const child = spawn(join(bin, "postgres"), ["-D", dir, "-p", String(port)], {
      env,
      stdio: ["ignore", log.fd, log.fd],
    })
    try {
      await once(child, "spawn")
    } finally {
      await log.close()
    }
    const pool = new Pool({
      host,
      port,
      database,
      user,
      password,
      ssl: false,
      max: 4,
      connectionTimeoutMillis: 1000,
      statement_timeout: 10000,
      query_timeout: 12000,
    })
    const closePool = monitorPoolShutdown(pool)
    pool.on("error", (error) => {
      connectionFailure ??= error
    })
    const instance: Instance = {
      role,
      pool,
      port,
      async stop(crash = false) {
        if (!live.has(instance)) return
        await closePool().catch((error: unknown) => {
          connectionFailure ??=
            error instanceof Error ? error : new Error("Database client shutdown failed")
        })
        if (child.exitCode === null && child.signalCode === null)
          child.kill(crash ? "SIGQUIT" : "SIGINT")
        await until(`${role} shutdown`, async () => child.exitCode !== null || child.signalCode !== null)
        const code = child.exitCode
        live.delete(instance)
        if (crash) {
          assert(code === 0 || code === 2)
          assert.match(
            await readFile(join(root, `${role}.log`), "utf8"),
            /received immediate shutdown request/,
          )
        } else assert.equal(code, 0, `${role} shutdown status`)
      },
    }
    live.add(instance)
    await until(`${role} startup`, async () => {
      assert.equal(child.exitCode, null, `${role} exited during startup`)
      const pid = await readFile(join(dir, "postmaster.pid"), "utf8").catch(() => "")
      if (pid.split("\n")[0] !== String(child.pid)) return false
      try {
        const { rows } = await pool.query(
          "SELECT current_setting('data_directory') AS dir, current_setting('listen_addresses') AS bind, pg_is_in_recovery() AS replica",
        )
        assert.equal(await realpath(rows[0].dir), dir)
        assert.equal(rows[0].bind, host)
        return rows[0].replica === (role === "standby")
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          ["57P03", "ECONNREFUSED"].includes(String(error.code))
        )
          return false
        throw error
      }
    })
    return instance
  }

  return {
    start,
    // Only hand the synthetic local connection to a drill-owned process.
    connection(db: Instance) {
      assert(live.has(db))
      return `postgresql://${user}:${password}@${host}:${db.port}/${database}`
    },
    hasChildren: () => live.size > 0,
    async close() {
      const stopped = await Promise.allSettled([...live].map((db) => db.stop()))
      for (const result of stopped) if (result.status === "rejected") throw result.reason
      if (connectionFailure) throw connectionFailure
    },
    async streaming(primary: Instance, standby: Instance) {
      await until("synchronous standby", async () => {
        const result =
          await primary.pool.query(`SELECT FROM pg_stat_replication WHERE application_name='drill'
          AND client_addr='127.0.0.1' AND state='streaming' AND sync_state='sync'`)
        const receiver = await standby.pool.query(
          "SELECT FROM pg_stat_wal_receiver WHERE sender_port=$1 AND sender_host=$2 AND status='streaming'",
          [primary.port, host],
        )
        return result.rowCount === 1 && receiver.rowCount === 1
      })
    },
    async archiveSchema(primary: Instance) {
      const archived = await primary.pool.query("SELECT pg_current_wal_flush_lsn() AS point")
      await archiveThrough(primary.pool, archived.rows[0].point)
    },
    async failover(primary: Instance, standby: Instance) {
      const { rows } = await primary.pool.query("SELECT pg_current_wal_flush_lsn() AS target")
      const target = rows[0].target as string
      await until("standby replay", async () => {
        const result = await standby.pool.query(
          "SELECT pg_is_in_recovery() AND pg_last_wal_replay_lsn() >= $1::pg_lsn AS ready",
          [target],
        )
        return result.rows[0].ready
      })
      const startTime = performance.now()
      await primary.stop(true)
      const result = await standby.pool.query("SELECT pg_promote(true, 8) AS promoted")
      assert.equal(result.rows[0].promoted, true)
      const promoted = await standby.pool.query(
        `SELECT pg_is_in_recovery() AS replica, pg_last_wal_replay_lsn() AS replay,
          pg_last_wal_replay_lsn() >= $1::pg_lsn AS reached, pg_walfile_name(pg_current_wal_lsn()) AS file`,
        [target],
      )
      const { replica, replay, file } = promoted.rows[0]
      assert.equal(replica, false)
      assert.equal(promoted.rows[0].reached, true)
      assert.equal(file.slice(0, 8), "00000002")
      console.log(
        JSON.stringify({
          step: "promoted",
          target,
          replay,
          timeline: 2,
          crashToPromotionMs: Math.ceil(performance.now() - startTime),
        }),
      )
    },
    async archivePoint(standby: Instance) {
      const { rows } = await standby.pool.query("SELECT pg_create_restore_point('reconciled') AS point")
      const point = rows[0].point as string
      // Include a transaction after the target in the same archived WAL.
      await standby.pool.query("CREATE TABLE after_restore_point(id int)")
      await archiveThrough(standby.pool, point)
      return point
    },
  }
}
