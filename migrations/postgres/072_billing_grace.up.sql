-- Failed payments (subscriptions phase 3b). How many days an organization whose payment failed keeps
-- its plan before it falls back to the free trial (D7; default 7). A platform setting staff change in
-- admin, like the catalog: tenants read it, only the catalog writer's function changes it, and each
-- change is recorded with who and why.

CREATE TABLE rfpilot.billing_settings (
  key text PRIMARY KEY CHECK (key IN ('grace_days')),
  organization_id uuid CHECK (organization_id IS NULL) REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  value integer NOT NULL CHECK (value BETWEEN 0 AND 60),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by_admin_id text CHECK (updated_by_admin_id IS NULL OR updated_by_admin_id ~ '^[a-f0-9]{24}$')
);
INSERT INTO rfpilot.billing_settings(key, value) VALUES ('grace_days', 7);

CREATE FUNCTION rfpilot.reject_billing_settings_rows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'billing settings are fixed: change a value, never add or remove one'; END $$;
CREATE TRIGGER billing_settings_fixed_rows BEFORE DELETE ON rfpilot.billing_settings
  FOR EACH ROW EXECUTE FUNCTION rfpilot.reject_billing_settings_rows();
CREATE TRIGGER billing_settings_no_truncate BEFORE TRUNCATE ON rfpilot.billing_settings
  FOR EACH STATEMENT EXECUTE FUNCTION rfpilot.reject_billing_settings_rows();

ALTER TABLE rfpilot.billing_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.billing_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read_billing_settings ON rfpilot.billing_settings FOR SELECT
  USING (organization_id IS NULL OR organization_id = rfpilot.current_organization_id());
GRANT SELECT, UPDATE ON rfpilot.billing_settings TO rfpilot_catalog_writer;
CREATE POLICY catalog_writer_read_billing_settings ON rfpilot.billing_settings FOR SELECT TO rfpilot_catalog_writer
  USING (organization_id IS NULL);
CREATE POLICY catalog_writer_change_billing_settings ON rfpilot.billing_settings FOR UPDATE TO rfpilot_catalog_writer
  USING (organization_id IS NULL) WITH CHECK (organization_id IS NULL);

ALTER TABLE rfpilot.catalog_changes DROP CONSTRAINT catalog_changes_action_check;
ALTER TABLE rfpilot.catalog_changes ADD CONSTRAINT catalog_changes_action_check CHECK (action IN (
  'plan_created','plan_updated','draft_saved','draft_discarded','version_published',
  'organizations_moved','credit_rule_added','model_price_added','enforcement_changed',
  'stripe_price_recorded','billing_setting_changed'
));

CREATE FUNCTION rfpilot.catalog_set_grace_days(p_days integer, p_actor text, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_from integer;
BEGIN
  IF p_days IS NULL OR p_days < 0 OR p_days > 60 THEN
    RAISE EXCEPTION 'the grace period is 0 to 60 days' USING ERRCODE = 'check_violation';
  END IF;
  SELECT value INTO v_from FROM rfpilot.billing_settings WHERE key = 'grace_days' AND organization_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'grace_days is not set' USING ERRCODE = 'no_data_found'; END IF;
  UPDATE rfpilot.billing_settings SET value = p_days, updated_at = clock_timestamp(), updated_by_admin_id = p_actor
   WHERE key = 'grace_days' AND organization_id IS NULL;
  PERFORM rfpilot.catalog_record('billing_setting_changed', NULL, NULL, p_actor, p_reason,
    jsonb_build_object('setting', 'grace_days', 'from', v_from, 'to', p_days));
END $$;
REVOKE EXECUTE ON FUNCTION rfpilot.catalog_set_grace_days(integer,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rfpilot.catalog_set_grace_days(integer,text,text) TO rfpilot_catalog_editor;
ALTER FUNCTION rfpilot.catalog_set_grace_days(integer,text,text) OWNER TO rfpilot_catalog_writer;
