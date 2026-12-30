-- SPDX-License-Identifier: AGPL-3.0-only
-- Keyset paging over authorized admissions never needs a hidden run as a cursor.
CREATE INDEX cp_run_page ON cp_receipts(project_id,created_at DESC,resource_id DESC)
  WHERE action='run.submit';
CREATE INDEX cp_actor_runs ON cp_receipts(project_id,credential_id,created_at DESC,resource_id DESC)
  WHERE action='run.submit';
