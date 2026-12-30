// SPDX-License-Identifier: AGPL-3.0-only

import type { Pool, PoolClient } from "pg"
import type { Measurement } from "./domain/cost.ts"
import {
  type Actor,
  type Completion,
  type Gate,
  type Inventory,
  type NodeProfile,
  type ProjectPolicy,
  type RunInput,
  type RunView,
  requireState,
  type SharedApproval,
} from "./domain/model.ts"
import type { NodePeer } from "./mtls.ts"
import { Database, transaction } from "./postgres/database.ts"
import * as accounting from "./postgres/ledger.ts"
import * as fleet from "./postgres/nodes.ts"
import * as queue from "./postgres/queue.ts"
import * as read from "./postgres/read.ts"
import { view } from "./postgres/records.ts"
import * as recovery from "./postgres/recovery.ts"
import { actorSchema, limitSchema, parse } from "./validation.ts"

export * from "./domain/cost.ts"
export * from "./domain/model.ts"
export { admission, eligible, hardwareReady, heartbeatSeconds, leaseSeconds } from "./domain/policy.ts"
export { authenticateNode, type NodePeer } from "./mtls.ts"
export { createNodeServer, type NodeTls } from "./node-server.ts"
export type { DurationProof, SettlementSink } from "./postgres/ledger.ts"
export type { Delivery } from "./postgres/read.ts"
export type { FenceProof, Report, RestoreProof } from "./postgres/recovery.ts"
export { installScheduler, migrateScheduler, schedulerSchemaVersion } from "./postgres/schema.ts"

// The caller owns the transaction and must roll it back on any error. Only
// authenticated adapters choose the project and actor. Never expose the full
// object as an RPC service or return a start grant before COMMIT.
export class SchedulerTx {
  readonly #db: Database
  constructor(client: PoolClient) {
    this.#db = new Database(client)
  }

  configureProject(policy: ProjectPolicy) {
    return queue.configure(this.#db, policy)
  }
  async policy(projectId: string) {
    const [row] = await this.#db.rows<{ policy: ProjectPolicy }>(
      "SELECT policy FROM sc_projects WHERE project_id=$1",
      [projectId],
    )
    return row?.policy ?? null
  }
  registerVolume(volume: { projectId: string; volumeId: string; location: string }) {
    return queue.registerVolume(this.#db, volume)
  }
  submit(actor: Actor, key: string, input: RunInput, operationId?: string) {
    return queue.submit(this.#db, actor, key, input, operationId)
  }
  cancel(actor: Actor, key: string, runId: string, expectedRevision?: string, operationId?: string) {
    return queue.cancel(this.#db, actor, key, runId, expectedRevision, operationId)
  }
  async byKey(actor: Actor, key: string) {
    const row = await read.receipt(this.#db, parse(actorSchema, actor), key)
    requireState(row, 404, "not_found")
    return row
  }
  async byOperation(projectId: string, operationId: string) {
    const row = await this.#db.one<{ response: RunView }>(
      "SELECT response FROM sc_receipts WHERE project_id=$1 AND operation_id=$2",
      [projectId, operationId],
    )
    return row.response
  }
  async getRun(projectId: string, runId: string) {
    return view(await read.getRun(this.#db, projectId, runId))
  }
  async owner(projectId: string, runId: string) {
    return (await read.getRun(this.#db, projectId, runId)).credential_id
  }
  runs(projectId: string, limit = 100, beforeRunId?: string) {
    return read.runs(this.#db, projectId, limit, beforeRunId)
  }
  nodes(projectId: string) {
    return read.nodes(this.#db, projectId)
  }
  drain(projectId: string, nodeId: string, expectedRevision?: string) {
    return fleet.drain(this.#db, projectId, nodeId, expectedRevision)
  }
  usage(projectId: string) {
    return read.usage(this.#db, projectId)
  }
  projection(projectId: string, authzVersion: string) {
    return read.projection(this.#db, projectId, authzVersion)
  }
  events(projectId: string, authzVersion: string, cursor: string, limit = 100) {
    return read.events(this.#db, projectId, authzVersion, cursor, limit)
  }
  outbox(limit = 100) {
    return read.outbox(this.#db, limit)
  }
  acknowledge(item: read.Delivery) {
    return read.acknowledge(this.#db, item)
  }
  pruneEvents(projectId: string, through: string) {
    return read.pruneEvents(this.#db, projectId, through)
  }

  // Operator and evidence adapters.
  pause(projectId: string, feature: Gate, paused: boolean, evidence: string) {
    return queue.gate(this.#db, projectId, feature, paused, evidence)
  }
  review(projectId: string, approval: SharedApproval | null) {
    return queue.review(this.#db, projectId, approval)
  }
  provisionNode(profile: NodeProfile) {
    return fleet.provisionNode(this.#db, profile)
  }
  drainPoolNode(poolId: string, nodeId: string, evidence: string) {
    return fleet.drainPoolNode(this.#db, poolId, nodeId, evidence)
  }
  rejoin(nodeId: string, evidence: string) {
    return fleet.rejoin(this.#db, nodeId, evidence)
  }
  freeze(poolId: string, frozen: boolean, evidence: string) {
    return recovery.freeze(this.#db, poolId, frozen, evidence)
  }
  attestDestruction(attemptId: string, receipt: string) {
    return recovery.attestDestruction(this.#db, attemptId, receipt)
  }
  fence(proof: recovery.FenceProof) {
    return recovery.fence(this.#db, proof)
  }
  reconcileRestore(projectId: string, runId: string, proof: recovery.RestoreProof) {
    return recovery.reconcileRestore(this.#db, projectId, runId, proof)
  }
  resolve(attemptId: string, completion: Completion) {
    return recovery.resolve(this.#db, attemptId, completion)
  }
  sweep(limit = 100) {
    return recovery.sweep(this.#db, parse(limitSchema, limit))
  }
  recordUsage(projectId: string, input: Measurement) {
    return accounting.recordUsage(this.#db, projectId, input)
  }
  durationQuote(
    projectId: string,
    runId: string,
    proof: Pick<accounting.DurationProof, "startedAt" | "durationMs">,
  ) {
    return accounting.durationQuote(this.#db, projectId, runId, proof)
  }
  resolveDuration(projectId: string, runId: string, proof: accounting.DurationProof) {
    return accounting.resolveDuration(this.#db, projectId, runId, proof)
  }
  reverseUsage(projectId: string, entryId: string, reversalId: string, evidence: string) {
    return accounting.reverseUsage(this.#db, projectId, entryId, reversalId, evidence)
  }
  ledger(projectId: string, from: string, to: string) {
    return accounting.ledger(this.#db, projectId, from, to)
  }
  ledgerPage(projectId: string, from: string, to: string, limit: number, cursor?: string) {
    return accounting.ledgerPage(this.#db, projectId, from, to, limit, cursor)
  }
  ledgerRevision(projectId: string, from: string, to: string, scope: string) {
    return accounting.ledgerRevision(this.#db, projectId, from, to, scope)
  }
  settlement(projectId: string, from: string, split: string, to: string) {
    return accounting.settlement(this.#db, projectId, from, split, to)
  }
  streamSettlement(
    projectId: string,
    from: string,
    split: string,
    to: string,
    sink: accounting.SettlementSink,
  ) {
    return accounting.streamSettlement(this.#db, projectId, from, split, to, sink)
  }
  costs(projectId: string, from: string, to: string) {
    return accounting.costs(this.#db, projectId, from, to)
  }

  // Node channel. Report rejection is a committed audit outcome.
  heartbeat(peer: NodePeer, inventory: Inventory) {
    return fleet.heartbeat(this.#db, peer, inventory)
  }
  claim(peer: NodePeer) {
    return fleet.claim(this.#db, peer)
  }
  orders(peer: NodePeer) {
    return fleet.orders(this.#db, peer)
  }
  authorizeStart(peer: NodePeer, attemptId: string) {
    return fleet.authorizeStart(this.#db, peer, attemptId)
  }
  started(peer: NodePeer, attemptId: string, jobId: string) {
    return recovery.started(this.#db, peer, attemptId, jobId)
  }
  renew(peer: NodePeer, attemptId: string) {
    return recovery.renew(this.#db, peer, attemptId)
  }
  publishVolume(
    peer: NodePeer,
    attemptId: string,
    generation: string,
    expected: string | null,
    head: string,
  ) {
    return recovery.publishVolume(this.#db, peer, attemptId, generation, expected, head)
  }
  finish(peer: NodePeer, attemptId: string, completion: Completion) {
    return recovery.finish(this.#db, peer, attemptId, completion)
  }
  abandon(peer: NodePeer, attemptId: string) {
    return recovery.abandon(this.#db, peer, attemptId)
  }
}

export class Scheduler {
  readonly #pool: Pool
  constructor(pool: Pool) {
    this.#pool = pool
  }
  transaction<T>(work: (tx: SchedulerTx) => Promise<T>) {
    return transaction(this.#pool, (client) => work(new SchedulerTx(client)))
  }
  snapshot<T>(work: (tx: SchedulerTx) => Promise<T>) {
    return transaction(this.#pool, (client) => work(new SchedulerTx(client)), true)
  }
}
