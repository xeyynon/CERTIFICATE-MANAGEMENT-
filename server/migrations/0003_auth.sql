-- 0003 (lane 1, W2): Better Auth's core tables, its rate-limit table, and tenancy (memberships, several organisations per user).
-- Auth tables follow Better Auth 1.7.30's documented core schema for Postgres (user, session, account,
-- verification) plus "rateLimit" (rateLimit.storage = 'database'). Names and camelCase columns must
-- match what the library queries. They are cross-tenant identity data: no RLS, app role only, never
-- the verify role.

CREATE TABLE "user" (
  id              text PRIMARY KEY,
  name            text NOT NULL,
  email           text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false,
  image           text,
  "createdAt"     timestamptz NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE session (
  id          text PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  token       text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "ipAddress" text,
  "userAgent" text,
  "userId"    text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE
);
CREATE INDEX session_user_id_idx ON session ("userId");

CREATE TABLE account (
  id                      text PRIMARY KEY,
  "accountId"             text NOT NULL,
  "providerId"            text NOT NULL,
  "userId"                text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  "accessToken"           text,
  "refreshToken"          text,
  "idToken"               text,
  "accessTokenExpiresAt"  timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  scope                   text,
  password                text,            -- scrypt hash (Better Auth default); never the password
  "createdAt"             timestamptz NOT NULL DEFAULT now(),
  "updatedAt"             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_user_id_idx ON account ("userId");

CREATE TABLE verification (
  id          text PRIMARY KEY,
  identifier  text NOT NULL,
  value       text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verification_identifier_idx ON verification (identifier);

-- Rate-limit counters in the database (not memory): shared by every web process, kept across restarts.
CREATE TABLE "rateLimit" (
  id            text PRIMARY KEY,
  key           text NOT NULL UNIQUE,     -- "<client ip>|<path>"
  count         integer NOT NULL,
  "lastRequest" bigint NOT NULL           -- epoch milliseconds
);

-- Users never get DELETE: account deletion is off in Better Auth (deleteUser not enabled).
GRANT SELECT, INSERT, UPDATE ON "user" TO cm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON session, account, verification, "rateLimit" TO cm_app;

-- ---------- Tenancy (DEC-014: a user may belong to several organisations) ----------
-- One row per (user, organisation). Role 'owner' only in v1. Tenant data: RLS ENABLE + FORCE.
-- The active organisation is a cookie the guard re-checks against this table on every request.
CREATE TABLE memberships (
  user_id    text NOT NULL REFERENCES "user" (id),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  role       text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tenant_id)
);
CREATE INDEX memberships_tenant_idx ON memberships (tenant_id);

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memberships
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
-- The owner role (which owns the SECURITY DEFINER lookups below) may read memberships and tenants by
-- user id. Needed only when the owner is not a superuser; FORCE applies policies to the table owner too.
CREATE POLICY owner_lookup ON memberships FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY owner_lookup ON tenants FOR SELECT TO CURRENT_USER USING (true);

GRANT SELECT ON memberships TO cm_app;    -- tenant-scoped reads only; writes go through create_organisation

-- The guard's lookup, before any tenant is known: `p_wanted` (the cm_org cookie) when the user is a member
-- of it, else the user's oldest membership, else NULL. Never trusts p_wanted on its own.
CREATE FUNCTION membership_tenant(p_user_id text, p_wanted uuid) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$
    SELECT m.tenant_id FROM public.memberships m
    WHERE m.user_id = p_user_id
    ORDER BY (m.tenant_id = p_wanted) IS TRUE DESC, m.created_at, m.tenant_id
    LIMIT 1
  $$;

-- The organisations a user belongs to (for the switcher). Crosses tenants, so it cannot use withTenant;
-- it returns only id, name, kind and when the user joined.
CREATE FUNCTION user_organisations(p_user_id text)
  RETURNS TABLE (id uuid, name text, kind text, joined_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$
    SELECT t.id, t.name, t.kind, m.created_at
    FROM public.memberships m JOIN public.tenants t ON t.id = m.tenant_id
    WHERE m.user_id = p_user_id
  $$;

-- Creates a tenant with its profile, the caller's owner membership and the audit row in one statement
-- (atomic). The profile is checked by the tenants CHECKs from 0001/0002 (name 1-200, kind in the list,
-- website https:// and at most 200, contact e-mail at most 254); a refusal keeps nothing.
-- The app role has no INSERT on tenants or memberships; this is its only way in.
CREATE FUNCTION create_organisation(p_name text, p_kind text, p_website text, p_contact_email text, p_user_id text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
  AS $$
DECLARE
  v_id   uuid := gen_random_uuid();
  v_prev text := current_setting('app.tenant_id', true);
BEGIN
  -- Act as the new tenant so the RLS policies hold even for a non-superuser owner.
  PERFORM set_config('app.tenant_id', v_id::text, true);
  INSERT INTO public.tenants (id, name, kind, website, contact_email)
    VALUES (v_id, btrim(p_name), p_kind, p_website, p_contact_email);
  INSERT INTO public.memberships (user_id, tenant_id, role) VALUES (p_user_id, v_id, 'owner');
  INSERT INTO public.audit_log (tenant_id, actor, action, subject_type, subject_id)
    VALUES (v_id, p_user_id, 'organisation.created', 'tenant', v_id::text);
  PERFORM set_config('app.tenant_id', coalesce(v_prev, ''), true);
  RETURN v_id;
END $$;

-- Functions are executable by PUBLIC by default; only the app role may call these.
REVOKE ALL ON FUNCTION membership_tenant(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION user_organisations(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION create_organisation(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION membership_tenant(text, uuid) TO cm_app;
GRANT EXECUTE ON FUNCTION user_organisations(text) TO cm_app;
GRANT EXECUTE ON FUNCTION create_organisation(text, text, text, text, text) TO cm_app;
