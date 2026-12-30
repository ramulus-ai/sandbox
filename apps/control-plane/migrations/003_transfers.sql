-- SPDX-License-Identifier: AGPL-3.0-only
-- Only metadata belongs in PostgreSQL. A generated ID addresses an immutable
-- encrypted object in the operator-selected project vault.
CREATE TABLE cp_transfer_backups (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  backup_id uuid NOT NULL UNIQUE,
  project_id text NOT NULL REFERENCES cp_projects,
  volume_id text NOT NULL,
  source text NOT NULL CHECK (source IN ('upload','capture')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 70 AND 16777216),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX cp_transfer_page ON cp_transfer_backups(project_id,volume_id,seq DESC);

-- A committed admission can survive a lost import reply. The terminal fact
-- is appended only after reconciliation with the original downstream request.
CREATE TABLE cp_transfer_restores (
  operation_id text PRIMARY KEY REFERENCES cp_receipts,
  restored_volume_id text,
  remote_operation_id text,
  failure text CHECK (failure IN ('target_rejected','target_conflict')),
  finished_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((failure IS NULL AND restored_volume_id IS NOT NULL AND remote_operation_id IS NOT NULL)
      OR (failure IS NOT NULL AND restored_volume_id IS NULL AND remote_operation_id IS NULL))
);
CREATE FUNCTION cp_immutable_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'transfer records are append only';
END $$;
CREATE TRIGGER cp_transfer_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON cp_transfer_backups
FOR EACH STATEMENT EXECUTE FUNCTION cp_immutable_transfer();
CREATE TRIGGER cp_restore_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON cp_transfer_restores
FOR EACH STATEMENT EXECUTE FUNCTION cp_immutable_transfer();
