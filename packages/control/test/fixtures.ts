// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect, createServer, type TLSSocket } from "node:tls"
import {
  authenticateNode,
  type Inventory,
  type NodeProfile,
  type ProjectPolicy,
  type SharedApproval,
} from "../src/index.ts"

export const imageDigest = `sha256:${"1".repeat(64)}`
export const policy: ProjectPolicy = {
  projectId: "project",
  organizationId: "org",
  trustDomain: "trusted",
  poolId: "pool",
  imageDigest,
  arch: "arm64",
  maxConcurrent: 3,
  maxQueued: 10,
  softLimitMicros: 1000,
  hardLimitMicros: 100000,
  cpuSecondMicros: 100,
  gibSecondMicros: 40,
}
export const actor = { projectId: policy.projectId, credentialId: "member" }
export const input = { command: ["echo", "一次", ""], cpus: 1, memoryMB: 256, timeoutSeconds: 60 }
export const inventory: Inventory = {
  bootId: "boot",
  attempts: [],
  images: [imageDigest],
  runtime: "dedicated",
  storage: true,
  hardQuota: true,
  defaultDeny: true,
}
export const node: NodeProfile = {
  nodeId: "node",
  poolId: "pool",
  fingerprint: "2".repeat(64),
  arch: "arm64",
  location: "disk",
  failureDomain: "zone_a",
  capacity: 4,
  cpus: 4,
  memoryMB: 4096,
  images: [imageDigest],
}
export const validUntil = "2099-01-01T00:00:00Z"
export const approval: SharedApproval = {
  imageDigest,
  failureDomains: ["zone_a", "zone_b"],
  validUntil,
  isolationReview: "review",
  storageReview: "storage",
  networkReview: "network",
  previewReview: "preview",
  cacheReview: "cache",
  imageProvenance: "image",
  keyRevocation: "revocation",
  capacityDrill: "load",
  failoverDrill: "failover",
  restoreDrill: "restore",
  settlementWindows: ["first", "second"],
  signedOffBy: "reviewer",
  unresolvedBlockers: 0,
}

// Ephemeral process-local certificate. Only a server-accepted socket is used
// as a NodePeer. No persistent key, external CA or live service is needed.
export async function channel() {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-mtls-"))
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        "peer.key",
        "-out",
        "peer.crt",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { cwd: dir, stdio: "ignore" },
    )
    const cert = readFileSync(join(dir, "peer.crt"))
    const opts = { cert, key: readFileSync(join(dir, "peer.key")), ca: cert, rejectUnauthorized: true }
    const server = createServer({ ...opts, requestCert: true })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw Error("missing_address")
    const accepted = once(server, "secureConnection")
    const client = connect({ ...opts, host: "127.0.0.1", port: address.port })
    await once(client, "secureConnect")
    const [socket] = (await accepted) as [TLSSocket]
    const peer = authenticateNode(socket)
    return {
      peer,
      tls: opts,
      close: async () => {
        client.destroy()
        socket.destroy()
        server.close()
        await once(server, "close")
      },
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
