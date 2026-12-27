-- Reverses 070. Recorded 'enforcement_changed' rows stay (the change record is permanent), so the
-- restored action check is NOT VALID: it holds for new rows only.
DROP POLICY IF EXISTS tenant_reads_own_organization_by_id ON rfpilot.organizations;
DROP FUNCTION IF EXISTS rfpilot.catalog_set_enforcement(text,text,text,text);

-- Publishes the plan's draft, which must be the version staff reviewed (p_version).
-- p_held: how many organizations the API held on their version first ("at_renewal"), recorded.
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
  -- Monthly allowances are enforced from phase 2c; until then a monthly latest version would drop
  -- the plan from the loaded catalog and send its organizations to the free trial.
  IF v_period <> 'lifetime' THEN RAISE EXCEPTION 'a monthly version cannot be published yet' USING ERRCODE = 'check_violation'; END IF;
  UPDATE rfpilot.plan_versions SET status = 'published', published_at = clock_timestamp() WHERE id = v_id;
  PERFORM rfpilot.catalog_record('version_published', p_key, p_version, p_actor, p_reason,
    jsonb_build_object('mode', p_mode, 'held', GREATEST(COALESCE(p_held, 0), 0)));
END $$;

ALTER TABLE rfpilot.catalog_changes DROP CONSTRAINT catalog_changes_action_check;
ALTER TABLE rfpilot.catalog_changes ADD CONSTRAINT catalog_changes_action_check CHECK (action IN (
  'plan_created','plan_updated','draft_saved','draft_discarded','version_published',
  'organizations_moved','credit_rule_added','model_price_added'
)) NOT VALID;

DROP TABLE IF EXISTS rfpilot.plan_limit_events;
DROP FUNCTION IF EXISTS rfpilot.reject_plan_limit_event_mutation();
DROP TABLE IF EXISTS rfpilot.plan_enforcement;
DROP FUNCTION IF EXISTS rfpilot.reject_plan_enforcement_rows();
