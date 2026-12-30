-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE cp_organizations (
  organization_id text PRIMARY KEY,
  name text NOT NULL,
  issuer text NOT NULL,
  owner_subject text NOT NULL
);

CREATE TABLE cp_projects (
  project_id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES cp_organizations,
  name text NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  authz_version bigint NOT NULL DEFAULT 1,
  UNIQUE (organization_id, name)
);

-- Local directory sync can disable an identity even if a stale ID token is valid.
CREATE TABLE cp_directory (
  issuer text NOT NULL,
  subject text NOT NULL,
  enabled boolean NOT NULL,
  allowed_groups text[],
  revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (issuer,subject)
);

CREATE TABLE cp_challenges (
  state_hash text PRIMARY KEY,
  binding_hash text NOT NULL,
  issuer text NOT NULL,
  verifier text NOT NULL,
  nonce text NOT NULL,
  reauthenticate boolean NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX cp_challenge_expiry ON cp_challenges(expires_at);

CREATE TABLE cp_sessions (
  token_hash text PRIMARY KEY,
  credential_id text NOT NULL UNIQUE,
  issuer text NOT NULL,
  subject text NOT NULL,
  groups text[] NOT NULL,
  authenticated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (issuer,subject) REFERENCES cp_directory
);
CREATE INDEX cp_identity ON cp_sessions(issuer,subject);
CREATE INDEX cp_session_expiry ON cp_sessions(expires_at);

CREATE TABLE cp_members (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES cp_projects,
  kind text NOT NULL CHECK (kind IN ('user','group')),
  subject text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer','developer','data-admin','project-admin','operator','auditor')),
  volume_ids text[] NOT NULL DEFAULT '{}',
  revision bigint NOT NULL DEFAULT 1,
  UNIQUE (project_id,kind,subject,role)
);
CREATE INDEX cp_bindings ON cp_members(kind,subject,project_id);

CREATE TABLE cp_accounts (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES cp_projects,
  name text NOT NULL,
  permissions text[] NOT NULL CHECK (cardinality(permissions) > 0),
  volume_ids text[] NOT NULL,
  token_hash text UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revision bigint NOT NULL DEFAULT 1,
  CHECK ((revoked_at IS NULL) = (token_hash IS NOT NULL))
);
CREATE INDEX cp_account_by_project ON cp_accounts(project_id,id);

-- Receipts store the hash of the key and only the non-secret part of a reply.
CREATE TABLE cp_receipts (
  operation_id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES cp_projects,
  credential_id text NOT NULL,
  key_hash text NOT NULL,
  fingerprint text NOT NULL,
  action text NOT NULL,
  resource_id text NOT NULL,
  status integer NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (credential_id,key_hash)
);
CREATE INDEX cp_receipt_list ON cp_receipts(project_id,credential_id,created_at DESC);

CREATE TABLE cp_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id text NOT NULL UNIQUE,
  organization_id text NOT NULL REFERENCES cp_organizations,
  project_id text REFERENCES cp_projects,
  actor_id text NOT NULL,
  delegation text NOT NULL,
  action text NOT NULL,
  resource_id text NOT NULL,
  operation_id text NOT NULL,
  result text NOT NULL,
  reason text NOT NULL,
  policy_version bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX cp_audit_page ON cp_audit(project_id,seq DESC);
CREATE INDEX cp_audit_operation ON cp_audit(project_id,operation_id);
CREATE TABLE cp_delivery (
  seq bigint PRIMARY KEY REFERENCES cp_audit,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION cp_queue_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO cp_delivery(seq) VALUES (NEW.seq);
  RETURN NEW;
END $$;
CREATE TRIGGER cp_audit_insert AFTER INSERT ON cp_audit
FOR EACH ROW EXECUTE FUNCTION cp_queue_audit();

CREATE FUNCTION cp_immutable_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit is append only';
END $$;
CREATE TRIGGER cp_audit_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON cp_audit
FOR EACH STATEMENT EXECUTE FUNCTION cp_immutable_audit();
