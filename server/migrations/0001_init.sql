-- 0001: tenants, row-level security, and the public-credential surface.
-- Runs as the owner role. The app connects as cm_app (non-owner, RLS applies: FORCE below),
-- verify connects as cm_verify (read-only, public_credentials only).

CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE TABLE tenants (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE programmes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX programmes_tenant_id_idx ON programmes (tenant_id);

-- With no tenant set, app_current_tenant() is NULL and every policy below matches nothing.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());

ALTER TABLE programmes ENABLE ROW LEVEL SECURITY;
ALTER TABLE programmes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON programmes
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- Public face of a credential, looked up only by its 128-bit random id (22 base64url chars).
-- Deliberately not tenant-scoped: it holds only what the public verify page may show.
-- Columns are finalised in Phase 1 (DEC-005).
CREATE TABLE public_credentials (
  public_id      text PRIMARY KEY CHECK (public_id ~ '^[A-Za-z0-9_-]{22}$'),
  status         text NOT NULL CHECK (status IN ('VALID', 'REVOKED', 'REPLACED')),
  credential_jwt text NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

GRANT USAGE ON SCHEMA public TO cm_app, cm_verify;
GRANT EXECUTE ON FUNCTION app_current_tenant() TO cm_app;
-- Tenants are created by the owner (seed/admin path) until Phase 1 adds sign-up.
GRANT SELECT, UPDATE ON tenants TO cm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON programmes TO cm_app;
GRANT SELECT, INSERT, UPDATE ON public_credentials TO cm_app;
GRANT SELECT ON public_credentials TO cm_verify;
