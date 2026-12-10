-- 0013 (Phase 2, lane P3): eligibility rules per event, per-recipient eligibility and overrides, and the
-- Google Sheets link source. Contract: MD/sessions/phase2/CONTRACT.md "P3 Rules, presets, sources".

-- Versioned rule sets. A new version is a new row; no row ever changes (cm_app gets SELECT and INSERT only,
-- and a trigger refuses UPDATE and DELETE even for the owner), so a version a batch was checked against stays
-- exactly what it was.
CREATE TABLE rule_sets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  event_id    uuid NOT NULL REFERENCES events (id),
  version     integer NOT NULL CHECK (version >= 1),
  rules       jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'array'),   -- [{ column, op, value }] (batches/rules.ts)
  created_by  text NOT NULL,                                          -- auth user id
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, version),
  UNIQUE (id, event_id)                                               -- target of batches' (rule_set_id, event_id)
);
CREATE INDEX rule_sets_tenant_idx ON rule_sets (tenant_id);

CREATE FUNCTION rule_sets_are_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rule_sets rows never change; add a new version' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER rule_sets_no_change BEFORE UPDATE OR DELETE OR TRUNCATE ON rule_sets
  FOR EACH STATEMENT EXECUTE FUNCTION rule_sets_are_immutable();

ALTER TABLE rule_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE rule_sets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rule_sets USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON rule_sets TO cm_app;

-- The rule version a batch was checked against at upload (null: the event had no rules then).
-- The composite key keeps it to a version of the batch's own event.
ALTER TABLE batches
  ADD COLUMN rule_set_id uuid,
  ADD CONSTRAINT batches_rule_set_fk FOREIGN KEY (rule_set_id, event_id) REFERENCES rule_sets (id, event_id);

-- 'url': a published Google Sheets CSV link.
ALTER TABLE batches DROP CONSTRAINT batches_source_check;
ALTER TABLE batches ADD CONSTRAINT batches_source_check CHECK (source IN ('upload', 'paste', 'url'));

-- Eligibility per recipient, decided at upload. An ineligible recipient is issued only once overridden
-- (with a reason, before issue). The reasons are readable sentences ("attendance 62 is below 75").
ALTER TABLE recipients
  ADD COLUMN eligible           boolean NOT NULL DEFAULT true,
  ADD COLUMN ineligible_reasons jsonb,
  ADD COLUMN override_reason    text CHECK (override_reason IS NULL OR length(btrim(override_reason)) BETWEEN 3 AND 500),
  ADD COLUMN overridden_by      text,
  ADD COLUMN overridden_at      timestamptz,
  ADD CONSTRAINT recipients_reasons_iff_ineligible CHECK (eligible = (ineligible_reasons IS NULL)),
  ADD CONSTRAINT recipients_reasons_array CHECK (ineligible_reasons IS NULL OR (jsonb_typeof(ineligible_reasons) = 'array' AND jsonb_array_length(ineligible_reasons) > 0)),
  ADD CONSTRAINT recipients_override_whole CHECK ((override_reason IS NULL) = (overridden_by IS NULL) AND (override_reason IS NULL) = (overridden_at IS NULL)),
  ADD CONSTRAINT recipients_override_only_ineligible CHECK (override_reason IS NULL OR NOT eligible);
