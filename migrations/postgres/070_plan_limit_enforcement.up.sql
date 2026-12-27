-- Plan limits, enforced (subscriptions phase 2c). Each new check has a switch that RFPilot staff set
-- in admin: 'report_only' (the check runs, a refusal it would have made is recorded, the request goes
-- on) or 'enforce' (the request is refused). Every switch starts 'report_only', so this migration
-- changes nothing a customer can do. The checks enforced before 2c (the lifetime proposal limit, and
-- the vendorResponses and proposalIntelligence features) have no switch and stay enforced.

-- One row per switchable check. Platform rows only, like the catalog: tenants read them, nobody
-- but the catalog writer's function changes them, and none is ever added or removed after this.
CREATE TABLE rfpilot.plan_enforcement (
  gate text PRIMARY KEY CHECK (gate IN (
    'proposals','aiCredits','seats','teams',
    'sendToVendors','assistant','investmentGuidance','microsoftSso','support'
  )),
  organization_id uuid CHECK (organization_id IS NULL) REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  mode text NOT NULL DEFAULT 'report_only' CHECK (mode IN ('report_only','enforce')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by_admin_id text CHECK (updated_by_admin_id IS NULL OR updated_by_admin_id ~ '^[a-f0-9]{24}$')
);
INSERT INTO rfpilot.plan_enforcement(gate) VALUES
  ('proposals'),('aiCredits'),('seats'),('teams'),
  ('sendToVendors'),('assistant'),('investmentGuidance'),('microsoftSso'),('support');

CREATE FUNCTION rfpilot.reject_plan_enforcement_rows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'plan enforcement switches are fixed: change a mode, never add or remove one'; END $$;
CREATE TRIGGER plan_enforcement_fixed_rows BEFORE DELETE ON rfpilot.plan_enforcement
  FOR EACH ROW EXECUTE FUNCTION rfpilot.reject_plan_enforcement_rows();
CREATE TRIGGER plan_enforcement_no_truncate BEFORE TRUNCATE ON rfpilot.plan_enforcement
  FOR EACH STATEMENT EXECUTE FUNCTION rfpilot.reject_plan_enforcement_rows();

ALTER TABLE rfpilot.plan_enforcement ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.plan_enforcement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read_plan_enforcement ON rfpilot.plan_enforcement FOR SELECT
  USING (organization_id IS NULL OR organization_id = rfpilot.current_organization_id());
GRANT SELECT, UPDATE ON rfpilot.plan_enforcement TO rfpilot_catalog_writer;
CREATE POLICY catalog_writer_read_plan_enforcement ON rfpilot.plan_enforcement FOR SELECT TO rfpilot_catalog_writer
  USING (organization_id IS NULL);
CREATE POLICY catalog_writer_change_plan_enforcement ON rfpilot.plan_enforcement FOR UPDATE TO rfpilot_catalog_writer
  USING (organization_id IS NULL) WITH CHECK (organization_id IS NULL);

-- What a check decided against an organization's plan: every refusal, and every refusal a
-- 'report_only' check would have made. Append-only, under the tenant policy, and it stays with the
-- organization in a tenant move, like usage. Staff read it per organization.
CREATE TABLE rfpilot.plan_limit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  gate text NOT NULL CHECK (gate IN (
    'proposals','aiCredits','seats','teams',
    'sendToVendors','assistant','investmentGuidance','microsoftSso','support'
  )),
  enforced boolean NOT NULL,
  plan_key text NOT NULL CHECK (plan_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  plan_version integer CHECK (plan_version IS NULL OR plan_version >= 1),
  used numeric(14,3) CHECK (used IS NULL OR used >= 0),
  allowed numeric(14,3) CHECK (allowed IS NULL OR allowed >= 0),
  period text CHECK (period IS NULL OR period = 'lifetime' OR period ~ '^[0-9]{4}-[0-9]{2}$'),
  member_external_user_id varchar(24)
    CHECK (member_external_user_id IS NULL OR member_external_user_id ~ '^[0-9a-f]{24}$'),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX plan_limit_events_org_time_idx ON rfpilot.plan_limit_events(organization_id, occurred_at DESC);

CREATE FUNCTION rfpilot.reject_plan_limit_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'plan_limit_events is append-only'; END $$;
CREATE TRIGGER plan_limit_events_no_mutation BEFORE UPDATE OR DELETE ON rfpilot.plan_limit_events
  FOR EACH ROW EXECUTE FUNCTION rfpilot.reject_plan_limit_event_mutation();

ALTER TABLE rfpilot.plan_limit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.plan_limit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_plan_limit_events ON rfpilot.plan_limit_events
  USING (organization_id = rfpilot.current_organization_id())
  WITH CHECK (organization_id = rfpilot.current_organization_id());

-- A switch change is a catalog change, recorded like the others.
ALTER TABLE rfpilot.catalog_changes DROP CONSTRAINT catalog_changes_action_check;
ALTER TABLE rfpilot.catalog_changes ADD CONSTRAINT catalog_changes_action_check CHECK (action IN (
  'plan_created','plan_updated','draft_saved','draft_discarded','version_published',
  'organizations_moved','credit_rule_added','model_price_added','enforcement_changed'
));

CREATE FUNCTION rfpilot.catalog_set_enforcement(p_gate text, p_mode text, p_actor text, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_from text;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('report_only','enforce') THEN
    RAISE EXCEPTION 'unknown enforcement mode' USING ERRCODE = 'check_violation';
  END IF;
  SELECT mode INTO v_from FROM rfpilot.plan_enforcement WHERE gate = p_gate AND organization_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown check %', p_gate USING ERRCODE = 'no_data_found'; END IF;
  UPDATE rfpilot.plan_enforcement SET mode = p_mode, updated_at = clock_timestamp(), updated_by_admin_id = p_actor
   WHERE gate = p_gate AND organization_id IS NULL;
  PERFORM rfpilot.catalog_record('enforcement_changed', NULL, NULL, p_actor, p_reason,
    jsonb_build_object('gate', p_gate, 'from', v_from, 'to', p_mode));
END $$;

-- Monthly allowances are enforced from here (by the 'proposals' and 'aiCredits' checks), so a
-- monthly version can be published. Every other check from 069 stays.
CREATE OR REPLACE FUNCTION rfpilot.catalog_publish(p_key text, p_version integer, p_mode text, p_held integer, p_actor text, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid; v_period text; v_limits jsonb; v_features jsonb;
BEGIN
  IF p_mode NOT IN ('at_renewal','now') THEN RAISE EXCEPTION 'unknown publish mode %', p_mode USING ERRCODE = 'check_violation'; END IF;
  SELECT v.id, v.allowance_period, v.limits, v.features INTO v_id, v_period, v_limits, v_features
    FROM rfpilot.plan_versions v JOIN rfpilot.plans p ON p.id = v.plan_id
   WHERE p.key = p_key AND p.organization_id IS NULL AND v.version = p_version AND v.status = 'draft' FOR UPDATE OF v;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan % has no draft version %', p_key, p_version USING ERRCODE = 'no_data_found'; END IF;
  PERFORM rfpilot.catalog_check_version(v_period, v_limits, v_features);
  -- The free trial is the fallback for unknown plans; it keeps a lifetime allowance.
  IF p_key = 'free_trial' AND v_period <> 'lifetime' THEN
    RAISE EXCEPTION 'the free trial keeps a lifetime allowance' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE rfpilot.plan_versions SET status = 'published', published_at = clock_timestamp() WHERE id = v_id;
  PERFORM rfpilot.catalog_record('version_published', p_key, p_version, p_actor, p_reason,
    jsonb_build_object('mode', p_mode, 'held', GREATEST(COALESCE(p_held, 0), 0)));
END $$;

REVOKE EXECUTE ON FUNCTION rfpilot.catalog_set_enforcement(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rfpilot.catalog_set_enforcement(text,text,text,text) TO rfpilot_catalog_editor;
ALTER FUNCTION rfpilot.catalog_set_enforcement(text,text,text,text) OWNER TO rfpilot_catalog_writer;

-- The AI credit check runs in the transaction that records a provider attempt, which sets only the
-- tenant's Postgres id (app.organization_id). It reads the organization's Mongo id to find its plan.
-- A tenant could read its own row only by its Mongo id (002); this lets it read the same row by its
-- Postgres id. SELECT only, and only the tenant's own row: a session with that id set can already
-- read every tenant row of that organization.
CREATE POLICY tenant_reads_own_organization_by_id ON rfpilot.organizations FOR SELECT
  USING (id = rfpilot.current_organization_id());
