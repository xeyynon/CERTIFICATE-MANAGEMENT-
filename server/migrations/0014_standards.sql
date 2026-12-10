-- 0014 (Phase 3, lane S1): wallet standards. Contract: MD/sessions/phase3/CONTRACT.md "S1 Wallet standards".
-- A certificate keeps its vc+jwt (credential_jwt, the primary format). credential_di is the same OB 3.0
-- credential with an embedded Data Integrity proof (eddsa-rdfc-2022), for wallets and outside verifiers.
-- NULL = not signed that way yet (certificates issued before Phase 3 until the standards.resign job runs).
-- Existing table grants cover the new columns: cm_app UPDATE on both tables, cm_verify SELECT on public_credentials.

ALTER TABLE certificates
  ADD COLUMN credential_di jsonb CHECK (credential_di IS NULL OR jsonb_typeof(credential_di) = 'object');

ALTER TABLE public_credentials
  ADD COLUMN credential_di jsonb CHECK (credential_di IS NULL OR jsonb_typeof(credential_di) = 'object');

-- GET /orgs/:tenantId/did.json answers only for an organisation that has issued (read by cm_verify).
CREATE INDEX public_credentials_tenant_idx ON public_credentials (tenant_id);
