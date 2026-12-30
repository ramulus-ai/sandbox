// SPDX-License-Identifier: AGPL-3.0-only

import type { Pool, PoolClient } from "pg"
import { requireState } from "../domain/model.ts"
import { transaction } from "./database.ts"

// Per-project counters serialize publication with commit. A global sequence
// alone can let readers advance over an uncommitted change.
const initial = `
CREATE TABLE sc_pools (
 pool_id text PRIMARY KEY, organization_id text NOT NULL, trust_domain text NOT NULL,
 isolation text NOT NULL CHECK(isolation IN ('dedicated','hardware')), frozen boolean NOT NULL DEFAULT false
);
CREATE SEQUENCE sc_turn;
CREATE TABLE sc_projects (
 project_id text PRIMARY KEY, pool_id text NOT NULL REFERENCES sc_pools,
 policy jsonb NOT NULL, approval jsonb, paused text[] NOT NULL DEFAULT '{}',
 spent bigint NOT NULL DEFAULT 0 CHECK(spent>=0), reserved bigint NOT NULL DEFAULT 0 CHECK(reserved>=0),
 revision bigint NOT NULL DEFAULT 1, last_served bigint NOT NULL DEFAULT 0
);
CREATE INDEX sc_fairness ON sc_projects(pool_id,last_served,project_id);
CREATE TABLE sc_streams (
 project_id text PRIMARY KEY REFERENCES sc_projects, seq bigint NOT NULL DEFAULT 0,
 floor bigint NOT NULL DEFAULT 0, salt uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE TABLE sc_events (
 project_id text NOT NULL REFERENCES sc_streams, seq bigint NOT NULL, entity text NOT NULL,
 resource_id text NOT NULL, revision bigint NOT NULL, kind text NOT NULL DEFAULT 'changed',
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 delivery_id uuid, retry_at timestamptz, delivered_at timestamptz,
 PRIMARY KEY(project_id,seq)
);
CREATE INDEX sc_pending ON sc_events(created_at) WHERE delivered_at IS NULL;
CREATE TABLE sc_nodes (
 node_id text PRIMARY KEY, pool_id text NOT NULL REFERENCES sc_pools,
 fingerprint text NOT NULL UNIQUE, profile jsonb NOT NULL, inventory jsonb,
 state text NOT NULL DEFAULT 'offline' CHECK(state IN ('offline','ready','draining','quarantined')),
 seen_at timestamptz, revision bigint NOT NULL DEFAULT 1
);
CREATE INDEX sc_nodes_pool ON sc_nodes(pool_id);
CREATE TABLE sc_volumes (
 project_id text NOT NULL REFERENCES sc_projects, volume_id text NOT NULL, location text NOT NULL,
 generation bigint NOT NULL DEFAULT 0, head text, revision bigint NOT NULL DEFAULT 1,
 PRIMARY KEY(project_id, volume_id)
);
CREATE TABLE sc_runs (
 run_id text PRIMARY KEY, project_id text NOT NULL REFERENCES sc_projects, operation_id text NOT NULL,
 credential_id text NOT NULL, volume_id text, command jsonb, cpus int NOT NULL, memory_mb int NOT NULL,
 timeout_seconds int NOT NULL, image text NOT NULL, rates jsonb NOT NULL, reserve bigint NOT NULL CHECK(reserve>=0),
 state text NOT NULL CHECK(state IN ('queued','assigned','running','canceling','recovery','canceled','timed_out','interrupted','failed','succeeded')),
 reason text, revision bigint NOT NULL DEFAULT 1, cleanup boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), deadline timestamptz NOT NULL,
 node_id text REFERENCES sc_nodes, attempt_id text, job_id text,
 started_at timestamptz, finished_at timestamptz, canceled_at timestamptz,
 FOREIGN KEY(project_id, volume_id) REFERENCES sc_volumes,
 UNIQUE(project_id,run_id), UNIQUE(project_id,operation_id),
 CHECK(cleanup = (state IN ('canceled','timed_out','interrupted','failed','succeeded'))),
 CHECK(NOT cleanup OR (command IS NULL AND finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX sc_writer ON sc_runs(project_id,volume_id) WHERE NOT cleanup;
CREATE INDEX sc_runs_recent ON sc_runs(project_id,created_at DESC,run_id DESC);
CREATE INDEX sc_queue ON sc_runs(project_id,state,created_at) WHERE NOT cleanup;
CREATE INDEX sc_queue_expiry ON sc_runs(deadline) WHERE state='queued';
CREATE INDEX sc_node_active ON sc_runs(node_id) WHERE NOT cleanup;
CREATE TABLE sc_receipts (
 project_id text NOT NULL, credential_id text NOT NULL, key_hash text NOT NULL,
 fingerprint text NOT NULL, operation_id text NOT NULL, run_id text NOT NULL,
 response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(project_id,credential_id,key_hash), UNIQUE(project_id,operation_id),
 FOREIGN KEY(project_id,run_id) REFERENCES sc_runs(project_id,run_id)
);
CREATE TABLE sc_attempts (
 attempt_id text PRIMARY KEY, run_id text NOT NULL REFERENCES sc_runs, node_id text NOT NULL REFERENCES sc_nodes,
 generation bigint, assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 lease_until timestamptz NOT NULL, intent_at timestamptz, stop_at timestamptz, fence_receipt text UNIQUE,
 cleanup_receipt text UNIQUE, destruction_receipt text UNIQUE, closed_at timestamptz,
 resolution text, completion jsonb, UNIQUE(run_id, attempt_id)
);
CREATE UNIQUE INDEX sc_one_attempt ON sc_attempts(run_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX sc_one_intent ON sc_attempts(run_id) WHERE intent_at IS NOT NULL;
CREATE INDEX sc_expiry ON sc_attempts(lease_until) WHERE closed_at IS NULL;
ALTER TABLE sc_runs ADD FOREIGN KEY(run_id,attempt_id) REFERENCES sc_attempts(run_id,attempt_id);
CREATE TABLE sc_history (
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 action text NOT NULL, resource_id text NOT NULL, evidence text NOT NULL, node_id text
);
CREATE TABLE sc_usage (
 project_id text NOT NULL REFERENCES sc_projects, entry_id text NOT NULL, resource_id text NOT NULL,
 run_id text, attempt_id text, meter text NOT NULL, rule text NOT NULL, evidence text NOT NULL,
 fingerprint text NOT NULL, dimension text NOT NULL, start_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 units bigint CHECK(units>=0), micros bigint CHECK(micros>=0), disposition text NOT NULL,
 corrects text, reverses text, hold bigint NOT NULL DEFAULT 0 CHECK(hold>=0),
 PRIMARY KEY(project_id, entry_id), FOREIGN KEY(project_id,run_id) REFERENCES sc_runs(project_id,run_id),
 FOREIGN KEY(run_id,attempt_id) REFERENCES sc_attempts(run_id,attempt_id),
 FOREIGN KEY(project_id,reverses) REFERENCES sc_usage(project_id,entry_id),
 UNIQUE(project_id,corrects), UNIQUE(project_id,reverses), CHECK(end_at>=start_at),
 CHECK(disposition IN ('confirmed','unknown','rejected','reversal'))
);
CREATE UNIQUE INDEX sc_meter_unique ON sc_usage(project_id, dimension) WHERE reverses IS NULL;
CREATE INDEX sc_window ON sc_usage(project_id,start_at,end_at);
`

const scopedActivity = `
CREATE TABLE sc_node_activity (
  project_id text NOT NULL REFERENCES sc_projects, node_id text NOT NULL REFERENCES sc_nodes,
  changes bigint NOT NULL DEFAULT 0, PRIMARY KEY(project_id,node_id)
);
CREATE TABLE sc_usage_duplicates (
  project_id text NOT NULL, source_id text NOT NULL, canonical_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(project_id,source_id),
  FOREIGN KEY(project_id,canonical_id) REFERENCES sc_usage(project_id,entry_id)
);
CREATE INDEX sc_unknown ON sc_usage(project_id,entry_id) WHERE disposition='unknown';
`

export const schedulerSchemaVersion = 3

export async function installScheduler(client: PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(58034520,1)")
  await client.query("CREATE TABLE IF NOT EXISTS sc_schema(version int PRIMARY KEY)")
  const { rows } = await client.query<{ version: number }>(
    "SELECT version FROM sc_schema ORDER BY version",
  )
  requireState(
    rows.length <= schedulerSchemaVersion && rows.every(({ version }, i) => version === i + 1),
    503,
    "unsupported_scheduler_schema",
  )
  if (!rows[0]) {
    await client.query(initial)
    await client.query("INSERT INTO sc_schema VALUES(1)")
  }
  if (rows.length < 2) {
    await client.query(scopedActivity)
    await client.query("INSERT INTO sc_schema VALUES(2)")
  }
  if (rows.length < 3) {
    await client.query("CREATE INDEX sc_ledger_order ON sc_usage(project_id,recorded_at,entry_id)")
    await client.query("INSERT INTO sc_schema VALUES(3)")
  }
}

export async function migrateScheduler(pool: Pool) {
  await transaction(pool, installScheduler)
}
