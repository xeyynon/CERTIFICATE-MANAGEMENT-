-- 0011 (Phase 2, lane P1): member roles, invitations, the approval policy and run approvals.
-- See MD/sessions/phase2/CONTRACT.md (Permissions, P1 Team, P1 Approvals).

-- ---------- Member roles ----------
ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check CHECK (role IN ('owner', 'issuer', 'approver'));
-- Owners change roles and remove members inside their own tenant (RLS: tenant policy from 0003).
-- New members arrive only through accept_invite (below) or create_organisation (0003).
GRANT UPDATE (role) ON memberships TO cm_app;
GRANT DELETE ON memberships TO cm_app;

-- The guard's lookup (one query per request): the active organisation, as membership_tenant() in 0003,
-- plus the user's role in it. Never trusts p_wanted on its own.
CREATE FUNCTION active_membership(p_user_id text, p_wanted uuid) RETURNS TABLE (tenant_id uuid, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$
    SELECT m.tenant_id, m.role FROM public.memberships m
    WHERE m.user_id = p_user_id
    ORDER BY (m.tenant_id = p_wanted) IS TRUE DESC, m.created_at, m.tenant_id
    LIMIT 1
  $$;

-- ---------- Invitations ----------
-- The token (256-bit) is made by the team.send-invite worker when it sends the e-mail; only its SHA-256
-- is stored, so neither this table nor the job queue holds a usable link.
CREATE TABLE invites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  email       text NOT NULL CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 254),
  role        text NOT NULL CHECK (role IN ('owner', 'issuer', 'approver')),
  token_hash  text UNIQUE CHECK (token_hash IS NULL OR token_hash ~ '^[0-9a-f]{64}$'),
  invited_by  text NOT NULL,                     -- auth user id
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  sent_at     timestamptz,
  accepted_at timestamptz,
  accepted_by text,
  revoked_at  timestamptz,
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL))
);
CREATE INDEX invites_tenant_idx ON invites (tenant_id, created_at DESC);
-- One open invitation per address and organisation (expired ones are closed by the route before a new one).
CREATE UNIQUE INDEX invites_one_open ON invites (tenant_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;

ALTER TABLE invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE invites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invites
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
-- For accept_invite (SECURITY DEFINER) when the owner role is not a superuser: find the tenant by token.
CREATE POLICY owner_lookup ON invites FOR SELECT TO CURRENT_USER USING (true);
GRANT SELECT, INSERT, UPDATE ON invites TO cm_app;

-- Accepting crosses tenants (the invitee is not a member yet), so it is a function, in the 0003 pattern.
-- In one statement: lock the invitation, check it is open and the account e-mail matches, add the
-- membership, close the invitation, write the audit row. Errors (SQLSTATE):
--   CMI01 not usable (unknown, expired, used or cancelled) · CMI02 e-mail differs · CMI03 already a member.
-- Nothing changes on any error.
CREATE FUNCTION accept_invite(p_token_hash text, p_user_id text, p_email text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
  AS $$
DECLARE
  v_tenant  uuid;
  v_id      uuid;
  v_email   text;
  v_role    text;
  v_prev    text := current_setting('app.tenant_id', true);
BEGIN
  SELECT i.tenant_id INTO v_tenant FROM public.invites i WHERE i.token_hash = p_token_hash;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'invite not usable' USING ERRCODE = 'CMI01';
  END IF;
  -- Act as that tenant so the RLS policies hold even for a non-superuser owner.
  PERFORM set_config('app.tenant_id', v_tenant::text, true);
  SELECT i.id, i.email, i.role INTO v_id, v_email, v_role FROM public.invites i
    WHERE i.token_hash = p_token_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
    FOR UPDATE;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'invite not usable' USING ERRCODE = 'CMI01';
  END IF;
  IF v_email <> lower(btrim(p_email)) THEN
    RAISE EXCEPTION 'invite e-mail differs' USING ERRCODE = 'CMI02';
  END IF;
  INSERT INTO public.memberships (user_id, tenant_id, role) VALUES (p_user_id, v_tenant, v_role) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'already a member' USING ERRCODE = 'CMI03';
  END IF;
  UPDATE public.invites SET accepted_at = now(), accepted_by = p_user_id WHERE id = v_id;
  INSERT INTO public.audit_log (tenant_id, actor, action, subject_type, subject_id, detail)
    VALUES (v_tenant, p_user_id, 'member.joined', 'user', p_user_id, jsonb_build_object('inviteId', v_id, 'role', v_role));
  PERFORM set_config('app.tenant_id', coalesce(v_prev, ''), true);
  RETURN v_tenant;
END $$;

REVOKE ALL ON FUNCTION active_membership(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION accept_invite(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION active_membership(text, uuid) TO cm_app;
GRANT EXECUTE ON FUNCTION accept_invite(text, text, text) TO cm_app;

-- ---------- Approval policy and run approvals ----------
-- How many distinct approvers a run needs before it may be issued (0 = no approval step).
ALTER TABLE tenants ADD COLUMN approvals_required smallint NOT NULL DEFAULT 0 CHECK (approvals_required BETWEEN 0 AND 3);

ALTER TABLE batches DROP CONSTRAINT batches_status_check;
ALTER TABLE batches ADD CONSTRAINT batches_status_check
  CHECK (status IN ('READY', 'PENDING_APPROVAL', 'APPROVED', 'RETURNED', 'REJECTED', 'ISSUING', 'ISSUED', 'FAILED'));
ALTER TABLE batches
  -- Copied from the tenant's policy at submit time (the policy may change later). 0 = never submitted.
  ADD COLUMN approvals_required smallint NOT NULL DEFAULT 0 CHECK (approvals_required BETWEEN 0 AND 3),
  ADD COLUMN submitted_at timestamptz,
  ADD COLUMN submitted_by text,
  -- Each submit starts a new round; votes count only within their round (a RETURNED run is voted on afresh).
  ADD COLUMN approval_round integer NOT NULL DEFAULT 0 CHECK (approval_round >= 0);

-- One vote per person per round. Append-only for the app role (no UPDATE or DELETE grant).
CREATE TABLE batch_approvals (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  batch_id  uuid NOT NULL REFERENCES batches (id),
  round     integer NOT NULL CHECK (round >= 1),
  user_id   text NOT NULL,
  decision  text NOT NULL CHECK (decision IN ('APPROVED', 'RETURNED', 'REJECTED')),
  reason    text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 3 AND 500),
  at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (batch_id, round, user_id),
  CHECK ((decision = 'APPROVED') = (reason IS NULL))
);
CREATE INDEX batch_approvals_tenant_idx ON batch_approvals (tenant_id);

ALTER TABLE batch_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE batch_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON batch_approvals
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON batch_approvals TO cm_app;
