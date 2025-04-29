-- 0012 (Phase 2, lane P2): partner API keys with a per-key token bucket, webhook endpoints and deliveries.
-- All three are tenant tables (RLS ENABLE + FORCE). The only cross-tenant path is api_key_take(), the partner
-- router's key check, which runs before any tenant is known.

-- ---------- API keys ----------
-- Key format cmk_<prefix>_<secret>; only the SHA-256 (hex) of the whole key is stored. The prefix is shown in
-- lists so an owner can tell keys apart. bucket_* hold the token bucket (in Postgres so every process shares it).
CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  prefix        text NOT NULL UNIQUE CHECK (prefix ~ '^[a-z0-9]{8}$'),
  secret_hash   text NOT NULL UNIQUE CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  bucket_tokens double precision NOT NULL DEFAULT 20 CHECK (bucket_tokens >= 0),
  bucket_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_keys_tenant_idx ON api_keys (tenant_id, created_at DESC);

-- ---------- Webhooks ----------
-- The secret signs deliveries, so it is stored as is (it cannot be hashed); it is returned only once, at create.
-- shortcut: plaintext at rest (like the database's other secrets); encrypt with an env key if the threat model asks.
CREATE TABLE webhook_endpoints (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  url        text NOT NULL CHECK (length(url) <= 2000 AND url ~ '^https?://'),
  secret     text NOT NULL CHECK (secret ~ '^whsec_[A-Za-z0-9_-]{43}$'),
  events     text[] NOT NULL CHECK (cardinality(events) >= 1 AND events <@ ARRAY['certificate.issued', 'certificate.revoked']),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_endpoints_tenant_idx ON webhook_endpoints (tenant_id);

-- One row per (endpoint, event). event_id is derived from (type, certificate id), so an emit repeated by an
-- at-least-once caller adds nothing. The payload holds ids only, never personal data.
CREATE TABLE webhook_deliveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  endpoint_id      uuid NOT NULL REFERENCES webhook_endpoints (id) ON DELETE CASCADE,
  event_id         uuid NOT NULL,
  type             text NOT NULL CHECK (type IN ('certificate.issued', 'certificate.revoked')),
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'FAILED')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_status_code integer CHECK (last_status_code IS NULL OR last_status_code BETWEEN 100 AND 599),
  last_error       text CHECK (last_error IS NULL OR last_error ~ '^[A-Z][A-Z0-9_]{0,39}$'),   -- a code, never a message
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  retry_until      timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_attempt_at  timestamptz,
  delivered_at     timestamptz,
  UNIQUE (endpoint_id, event_id)
);
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (endpoint_id, created_at DESC, id DESC);
CREATE INDEX webhook_deliveries_tenant_idx ON webhook_deliveries (tenant_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['api_keys', 'webhook_endpoints', 'webhook_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
  END LOOP;
END $$;
-- The owner role (which owns api_key_take below) reads and updates keys by hash. Needed only when the owner is
-- not a superuser; FORCE applies policies to the table owner too.
CREATE POLICY owner_key_check ON api_keys TO CURRENT_USER USING (true) WITH CHECK (true);

-- The partner router's key check and rate limit, in one atomic step, before any tenant is known.
-- Finds the live key with this hash (row-locked, so concurrent requests on one key queue here), refills the
-- bucket for the time since the last take, and takes one token when there is one. No row = unknown or revoked.
-- clock_timestamp(), not now(): the time after the lock wait, so elapsed time is never negative.
CREATE FUNCTION api_key_take(p_secret_hash text, p_capacity double precision, p_refill_per_sec double precision)
  RETURNS TABLE (key_id uuid, tenant_id uuid, allowed boolean, retry_after_seconds integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
  AS $$
DECLARE
  k        record;
  v_now    timestamptz;
  v_tokens double precision;
BEGIN
  -- A limit of 0 or less would silently turn the check off (or divide by zero): refuse it.
  IF p_capacity IS NULL OR p_capacity < 1 OR p_refill_per_sec IS NULL OR p_refill_per_sec <= 0 THEN
    RAISE EXCEPTION 'api_key_take: capacity must be >= 1 and refill > 0' USING ERRCODE = '22023';
  END IF;
  SELECT a.id, a.tenant_id, a.bucket_tokens, a.bucket_at INTO k
    FROM public.api_keys a
   WHERE a.secret_hash = p_secret_hash AND a.revoked_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_now := clock_timestamp();
  v_tokens := least(p_capacity, k.bucket_tokens + greatest(0, extract(epoch FROM v_now - k.bucket_at)) * p_refill_per_sec);
  IF v_tokens >= 1 THEN
    UPDATE public.api_keys SET bucket_tokens = v_tokens - 1, bucket_at = v_now, last_used_at = v_now WHERE id = k.id;
    RETURN QUERY SELECT k.id, k.tenant_id, true, 0;
  ELSE
    RETURN QUERY SELECT k.id, k.tenant_id, false, greatest(1, ceil((1 - v_tokens) / p_refill_per_sec))::integer;
  END IF;
END $$;

REVOKE ALL ON FUNCTION api_key_take(text, double precision, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_key_take(text, double precision, double precision) TO cm_app;

-- Keys are revoked (revoked_at), never deleted. Endpoints may be deleted; their deliveries go with them.
GRANT SELECT, INSERT, UPDATE ON api_keys TO cm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_endpoints TO cm_app;
GRANT SELECT, INSERT, UPDATE ON webhook_deliveries TO cm_app;
