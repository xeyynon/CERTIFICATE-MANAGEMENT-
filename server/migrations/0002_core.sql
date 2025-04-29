-- 0002: Phase 1 core schema (the contract the parallel lanes build on; see MD/sessions/phase1/CONTRACT.md).
-- Tenant tables: RLS ENABLE + FORCE with the tenant policy. Public projection tables (public_*): no RLS,
-- read-only for cm_verify, written by cm_app in the same transaction as the tenant row they mirror.

-- General model (DEC-014): an organisation issues certificates for any event, to people in any role.

-- Organisation profile (the tenant is the organisation). Shown on the verify page and in the credential.
ALTER TABLE tenants
  ADD COLUMN kind text NOT NULL DEFAULT 'other'
    CHECK (kind IN ('club', 'company', 'institute', 'community', 'nonprofit', 'government', 'individual', 'other')),
  ADD COLUMN website text CHECK (website IS NULL OR (website ~ '^https://' AND length(website) <= 200)),
  ADD COLUMN contact_email text CHECK (contact_email IS NULL OR length(contact_email) <= 254);

-- Events replace Phase 0's programmes: anything certificates are issued for.
ALTER TABLE programmes RENAME TO events;
ALTER INDEX programmes_tenant_id_idx RENAME TO events_tenant_idx;
ALTER TABLE events
  ADD COLUMN kind text NOT NULL DEFAULT 'other'
    CHECK (kind IN ('webinar', 'workshop', 'hackathon', 'course', 'competition', 'conference', 'membership', 'internship', 'meetup', 'other')),
  ADD COLUMN starts_on date,
  ADD COLUMN ends_on date,
  ADD COLUMN location_kind text CHECK (location_kind IN ('online', 'in_person', 'hybrid')),
  ADD COLUMN location text CHECK (location IS NULL OR length(location) <= 300),
  ADD COLUMN about text CHECK (about IS NULL OR length(about) <= 2000),
  ADD COLUMN archived_at timestamptz,
  ADD CONSTRAINT events_dates_order CHECK (ends_on IS NULL OR starts_on IS NULL OR ends_on >= starts_on);

-- Templates: a background (stored once, converted to JPEG at upload) + a layout in PDF points.
CREATE TABLE templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  default_role text CHECK (default_role IS NULL OR length(btrim(default_role)) BETWEEN 1 AND 80),
  created_at  timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE INDEX templates_tenant_idx ON templates (tenant_id);

CREATE TABLE template_versions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  template_id     uuid NOT NULL REFERENCES templates (id),
  version         integer NOT NULL CHECK (version >= 1),
  background_key  text NOT NULL,             -- storage key of the JPEG background
  background_sha256 text NOT NULL,
  page_width_pt   numeric(8, 2) NOT NULL CHECK (page_width_pt > 0),
  page_height_pt  numeric(8, 2) NOT NULL CHECK (page_height_pt > 0),
  layout          jsonb NOT NULL,            -- TemplateLayout (server/src/contracts.ts)
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_id, version)
);
CREATE INDEX template_versions_tenant_idx ON template_versions (tenant_id);

-- Batches ("issue runs" in the UI): one list of recipients, for one event, in one role, with one template version.
CREATE TABLE batches (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  event_id            uuid NOT NULL REFERENCES events (id),
  template_version_id uuid NOT NULL REFERENCES template_versions (id),
  role                text NOT NULL CHECK (length(btrim(role)) BETWEEN 1 AND 80),   -- Participant, Winner, Speaker, ...
  source              text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'paste')),
  email_subject       text CHECK (email_subject IS NULL OR length(email_subject) BETWEEN 1 AND 200),
  email_body          text CHECK (email_body IS NULL OR length(email_body) BETWEEN 1 AND 5000),
  name                text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  status              text NOT NULL DEFAULT 'READY' CHECK (status IN ('READY', 'ISSUING', 'ISSUED', 'FAILED')),
  row_count           integer NOT NULL CHECK (row_count >= 0),
  created_by          text NOT NULL,          -- auth user id
  created_at          timestamptz NOT NULL DEFAULT now(),
  issue_requested_at  timestamptz,
  issued_at           timestamptz
);
CREATE INDEX batches_tenant_created_idx ON batches (tenant_id, created_at DESC);

CREATE TABLE recipients (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  batch_id    uuid NOT NULL REFERENCES batches (id),
  row_number  integer NOT NULL CHECK (row_number >= 2),    -- spreadsheet row (row 1 = headers)
  external_id text CHECK (external_id IS NULL OR length(external_id) BETWEEN 1 AND 64),   -- optional (roll no., member no.)
  full_name   text NOT NULL CHECK (length(btrim(full_name)) BETWEEN 1 AND 120),
  email       text CHECK (email IS NULL OR length(email) <= 254),
  identity_key text NOT NULL CHECK (identity_key ~ '^[ein]:.+' AND length(identity_key) <= 300), -- server/src/identity.ts
  fields      jsonb NOT NULL DEFAULT '{}'::jsonb,          -- extra sheet columns used by the layout
  UNIQUE (batch_id, row_number),
  UNIQUE (batch_id, identity_key)
);
CREATE INDEX recipients_tenant_idx ON recipients (tenant_id);

-- Bitstring Status List bookkeeping (authoritative bits); the signed public copy is public_status_lists.
CREATE TABLE status_lists (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  purpose     text NOT NULL DEFAULT 'revocation' CHECK (purpose IN ('revocation')),
  size        integer NOT NULL DEFAULT 131072 CHECK (size >= 131072 AND size % 8 = 0),
  next_index  integer NOT NULL DEFAULT 0 CHECK (next_index >= 0),
  bits        bytea NOT NULL,                -- size/8 bytes, bit i = 1 means revoked
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (next_index <= size)
);
CREATE INDEX status_lists_tenant_idx ON status_lists (tenant_id);

CREATE TABLE certificates (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL REFERENCES tenants (id),
  batch_id                 uuid NOT NULL REFERENCES batches (id),
  recipient_id             uuid NOT NULL UNIQUE REFERENCES recipients (id),
  event_id                 uuid NOT NULL REFERENCES events (id),
  role                     text NOT NULL CHECK (length(btrim(role)) BETWEEN 1 AND 80),
  identity_key             text NOT NULL,          -- recipients.identity_key: one VALID per (event, role, person)
  public_id                text NOT NULL UNIQUE CHECK (public_id ~ '^[A-Za-z0-9_-]{22}$'),
  status                   text NOT NULL DEFAULT 'VALID' CHECK (status IN ('VALID', 'REVOKED', 'REPLACED')),
  status_list_id           uuid NOT NULL REFERENCES status_lists (id),
  status_index             integer NOT NULL CHECK (status_index >= 0),
  credential_jwt           text NOT NULL,
  kid                      text NOT NULL,
  issued_at                timestamptz NOT NULL DEFAULT now(),
  revoked_at               timestamptz,
  revoke_reason            text CHECK (revoke_reason IS NULL OR length(btrim(revoke_reason)) BETWEEN 3 AND 500),
  replaced_by              uuid REFERENCES certificates (id),
  holder_token_hash        text,                   -- sha256 of the holder link token (plaintext never stored)
  holder_token_expires_at  timestamptz,
  UNIQUE (status_list_id, status_index),
  CHECK ((status = 'VALID') = (revoked_at IS NULL)),
  CHECK (status <> 'REPLACED' OR replaced_by IS NOT NULL)
);
CREATE UNIQUE INDEX certificates_one_valid ON certificates (tenant_id, event_id, role, identity_key) WHERE status = 'VALID';
CREATE INDEX certificates_tenant_event_idx ON certificates (tenant_id, event_id, issued_at DESC);
CREATE INDEX certificates_batch_idx ON certificates (batch_id);

CREATE TABLE deliveries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  certificate_id  uuid NOT NULL REFERENCES certificates (id),
  channel         text NOT NULL DEFAULT 'EMAIL' CHECK (channel IN ('EMAIL')),
  to_address      text NOT NULL,
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
  attempts        integer NOT NULL DEFAULT 0,
  last_error_code text,
  idempotency_key text NOT NULL UNIQUE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX deliveries_certificate_idx ON deliveries (certificate_id);

-- Append-only audit log: the only defence after a key compromise, and DPDP wants logs kept.
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  actor        text NOT NULL,                 -- auth user id, or 'system:<worker>'
  action       text NOT NULL,                 -- e.g. 'batch.created', 'certificate.revoked'
  subject_type text NOT NULL,
  subject_id   text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- no personal data beyond ids
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant_at_idx ON audit_log (tenant_id, at DESC);
CREATE FUNCTION audit_log_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();

-- Row-level security on every tenant table.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['templates','template_versions','batches','recipients','status_lists','certificates','deliveries','audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;

-- Public projections, readable by the verify role. Only what a public verify answer may show.
ALTER TABLE public_credentials
  ADD COLUMN tenant_id        uuid REFERENCES tenants (id),
  ADD COLUMN certificate_id   uuid UNIQUE REFERENCES certificates (id),
  ADD COLUMN issuer_name      text,
  ADD COLUMN issuer_kind      text,
  ADD COLUMN issuer_website   text,
  ADD COLUMN event_name       text,
  ADD COLUMN role             text,
  ADD COLUMN holder_name      text,
  ADD COLUMN issued_on        date,
  ADD COLUMN replaced_by_public_id text;

CREATE TABLE public_status_lists (
  id             uuid PRIMARY KEY REFERENCES status_lists (id),
  credential_jwt text NOT NULL,              -- signed BitstringStatusListCredential (vc+jwt)
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public_keys (
  kid        text PRIMARY KEY CHECK (length(kid) BETWEEN 8 AND 128),
  public_jwk jsonb NOT NULL CHECK (NOT (public_jwk ? 'd')),   -- never a private key
  status     text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);

-- Grants.
GRANT SELECT, INSERT, UPDATE ON events TO cm_app;
GRANT SELECT, INSERT, UPDATE ON templates, template_versions, batches, recipients, status_lists, certificates, deliveries TO cm_app;
-- Draft runs (READY, never issued) can be deleted with their recipients (W1; DELETE /api/batches/:id checks the state).
GRANT DELETE ON batches, recipients TO cm_app;
GRANT SELECT, INSERT ON audit_log TO cm_app;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO cm_app;
GRANT SELECT, INSERT, UPDATE ON public_credentials, public_status_lists TO cm_app;
GRANT SELECT ON public_keys TO cm_app;           -- keys are registered by the owner-run key script
GRANT SELECT ON public_credentials, public_status_lists, public_keys TO cm_verify;
