// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { X509Certificate } from "node:crypto"
import { once } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { request } from "node:https"
import { join } from "node:path"
import { createNodeServer, type Scheduler } from "@sandbox/control"

// Use the real authenticated transport, even for stale reports. The lab CA
// and both leaf keys live only in the private rehearsal directory.
export async function identities(root: string) {
  const run = (args: string) =>
    execFileSync("openssl", args.split(" "), {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
      stdio: "ignore",
      timeout: 10000,
    })
  run("req -x509 -newkey rsa:2048 -nodes -subj /CN=Drill-CA -days 1 -keyout ca.key -out ca.crt")
  const ca = await readFile(join(root, "ca.crt"))
  const issue = async (name: "server" | "client") => {
    run(`req -new -newkey rsa:2048 -nodes -subj /CN=${name} -keyout ${name}.key -out ${name}.csr`)
    await writeFile(
      join(root, "extensions"),
      `subjectAltName=IP:127.0.0.1\nextendedKeyUsage=${name}Auth\n`,
    )
    run(
      `x509 -req -in ${name}.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile extensions -out ${name}.crt`,
    )
    return {
      ca,
      cert: await readFile(join(root, `${name}.crt`)),
      key: await readFile(join(root, `${name}.key`)),
    }
  }
  const server = await issue("server")
  const client = await issue("client")
  return {
    server,
    client,
    fingerprint: new X509Certificate(client.cert).fingerprint256.replaceAll(":", "").toLowerCase(),
  }
}

type Credentials = Awaited<ReturnType<typeof identities>>
export type Send = <T = unknown>(message: object, rejection?: string) => Promise<T>

export async function withNode<T>(
  scheduler: Scheduler,
  tls: Credentials,
  work: (send: Send) => Promise<T>,
) {
  const server = createNodeServer(scheduler, tls.server)
  const host = "127.0.0.1"
  server.listen(0, host)
  await once(server, "listening")
  try {
    const address = server.address()
    assert(address && typeof address === "object")
    const send: Send = async <R>(message: object, rejection?: string) => {
      const response = await new Promise<{ status: number | undefined; body: string }>(
        (resolve, reject) => {
          const req = request(
            {
              ...tls.client,
              host,
              port: address.port,
              agent: false,
              path: "/node/v1",
              method: "POST",
              signal: AbortSignal.timeout(5000),
              headers: { "Content-Type": "application/json" },
            },
            (res) => {
              let body = ""
              res.setEncoding("utf8")
              res.on("data", (chunk) => {
                body += chunk
              })
              res.on("error", reject)
              res.on("end", () => resolve({ status: res.statusCode, body }))
            },
          )
          req.on("error", reject)
          req.end(JSON.stringify(message))
        },
      )
      const parsed = JSON.parse(response.body)
      assert.equal(response.status, rejection ? 409 : 200, parsed.error?.code)
      assert.equal(parsed.error?.code, rejection)
      return parsed.result as R
    }
    return await work(send)
  } finally {
    server.close()
    await once(server, "close")
  }
}
