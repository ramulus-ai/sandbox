-- SPDX-License-Identifier: AGPL-3.0-only
-- Apply as the archive owner in a dedicated, trusted schema. The delivery
-- worker can insert records and compare receipts without reading their bodies.
CREATE TABLE IF NOT EXISTS sandbox_audit_archive (
  id text PRIMARY KEY,
  record jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE VIEW sandbox_audit_receipts WITH (security_barrier = true) AS
  SELECT id, sha256(convert_to(record::text, 'UTF8')) AS record_digest
  FROM sandbox_audit_archive;
