// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto"
import type { SchedulerTx } from "@sandbox/control"
import type { PoolClient } from "pg"
import { z } from "zod"
import { audit } from "./audit.ts"
import { id, name, Problem, requireAccess, subject } from "./common.ts"
import { https } from "./identity.ts"
import type { Queue } from "./queue.ts"

export async function provisionNode(db: PoolClient, queue: SchedulerTx, input: unknown) {
  const { projectId, node } = z
    .strictObject({
      projectId: id,
      node: z.strictObject({
        nodeId: id,
        poolId: id,
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
        arch: z.enum(["arm64", "amd64"]),
        location: id,
        failureDomain: id,
        capacity: z.number().int().positive(),
        cpus: z.number().int().positive(),
        memoryMB: z.number().int().positive(),
        images: z
          .array(z.string().regex(/^sha256:[0-9a-f]{64}$/))
          .min(1)
          .max(256),
      }),
    })
    .parse(input)
  const { rows } = await db.query<{ organization_id: string; authz_version: string }>(
    "SELECT organization_id,authz_version FROM cp_projects WHERE project_id=$1 FOR UPDATE",
    [projectId],
  )
  const project = rows[0]
  const policy = await queue.policy(projectId)
  requireAccess(
    project &&
      policy &&
      project.organization_id === policy.organizationId &&
      policy.poolId === node.poolId &&
      policy.arch === node.arch &&
      node.images.includes(policy.imageDigest),
  )
  await queue.provisionNode(node)
  await audit(db, {
    organizationId: project.organization_id,
    projectId,
    actorId: "operator",
    delegation: "offline",
    action: "node.provision",
    operationId: randomUUID(),
    resourceId: node.nodeId,
    policyVersion: project.authz_version,
  })
}

const units = z.number().int().nonnegative()
const cap = z.number().int().min(1).max(100000)
const policy = z.strictObject({
  trustDomain: id,
  poolId: id,
  imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  arch: z.enum(["amd64", "arm64"]),
  maxConcurrent: cap,
  maxQueued: cap,
  softLimitMicros: units,
  hardLimitMicros: units,
  cpuSecondMicros: units,
  gibSecondMicros: units,
  maxCpus: z.number().int().min(1).max(256).default(1),
  maxMemoryMB: z.number().int().min(32).max(1048576).default(512),
  maxTimeoutSeconds: z.number().int().min(1).max(86400).default(300),
})

export async function provision(db: PoolClient, queue: Queue, input: unknown) {
  const config = z
    .strictObject({
      organizationId: id,
      organizationName: name,
      issuer: z.string(),
      ownerSubject: subject,
      projectId: id,
      projectName: name,
      operatorSubject: subject.optional(),
      policy: policy.optional(),
    })
    .parse(input)
  const {
    organizationId,
    organizationName,
    issuer,
    ownerSubject,
    projectId,
    projectName,
    operatorSubject,
  } = config
  https(issuer)
  await db.query(
    `INSERT INTO cp_organizations(organization_id,name,issuer,owner_subject)
    VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id) DO NOTHING`,
    [organizationId, organizationName, issuer, ownerSubject],
  )
  const org = await db.query(
    `SELECT 1 FROM cp_organizations WHERE organization_id=$1 AND name=$2 AND issuer=$3
    AND owner_subject=$4 FOR UPDATE`,
    [organizationId, organizationName, issuer, ownerSubject],
  )
  requireAccess(org.rowCount)
  const created = await db.query(
    `INSERT INTO cp_projects(project_id,organization_id,name) VALUES ($1,$2,$3)
    ON CONFLICT(project_id) DO NOTHING`,
    [projectId, organizationId, projectName],
  )
  const project = await db.query<{ authz_version: string }>(
    `SELECT authz_version FROM cp_projects WHERE project_id=$1
    AND organization_id=$2 AND name=$3 FOR UPDATE`,
    [projectId, organizationId, projectName],
  )
  const row = project.rows[0]
  requireAccess(row)
  if (created.rowCount) {
    await db.query(
      "INSERT INTO cp_members(id,project_id,kind,subject,role) VALUES ($1,$2,'user',$3,'project-admin')",
      [randomUUID(), projectId, ownerSubject],
    )
  } else if (!config.policy) {
    throw new Problem(409, "already_provisioned")
  }
  if (config.policy) {
    if (await queue.policy(projectId)) throw new Problem(409, "already_provisioned")
    await queue.configureProject({ ...config.policy, projectId, organizationId })
  }
  if (operatorSubject) {
    await db.query(
      "INSERT INTO cp_members(id,project_id,kind,subject,role) VALUES ($1,$2,'user',$3,'operator')",
      [randomUUID(), projectId, operatorSubject],
    )
    await db.query("UPDATE cp_projects SET authz_version=authz_version+1 WHERE project_id=$1", [
      projectId,
    ])
  }
  await audit(db, {
    organizationId,
    projectId,
    actorId: "operator",
    delegation: "offline",
    action: "project.provision",
    operationId: randomUUID(),
    resourceId: projectId,
    policyVersion: row.authz_version,
  })
}
