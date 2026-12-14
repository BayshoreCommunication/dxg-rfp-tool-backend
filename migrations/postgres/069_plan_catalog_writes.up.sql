-- Staff writes to the plan catalog and usage rates (subscriptions phase 2b). The API's database
-- role is subject to row-level security and may not hold the table-owner role (DECISIONS
-- 2026-11-04), so it can read these platform tables and write none of them. This migration adds a
-- small set of validated functions that are the ONLY way to change them from the API. They run as
-- rfpilot_catalog_writer, a role nobody can log in as, which may insert and update platform rows
-- (organization_id null) in these tables and nothing else. Every call records who did it and why.
--
-- Who may call them: only members of rfpilot_catalog_editor (NOLOGIN), never PUBLIC. The API's
-- login role is made a member at deploy, as its table grants are:
--   GRANT rfpilot_catalog_editor TO <the API's database role>;
-- Without it the editor fails closed (permission denied) and nothing else changes. The functions
-- check every value themselves, so a member can't publish what the API would refuse.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'rfpilot_catalog_writer') THEN
    CREATE ROLE rfpilot_catalog_writer NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'rfpilot_catalog_editor') THEN
    CREATE ROLE rfpilot_catalog_editor NOLOGIN;
  END IF;
  -- The migration role must be able to make the functions below owned by the writer.
  EXECUTE format('GRANT rfpilot_catalog_writer TO %I', current_user);
END $$;

GRANT USAGE ON SCHEMA rfpilot TO rfpilot_catalog_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON rfpilot.plans, rfpilot.plan_versions TO rfpilot_catalog_writer;
GRANT SELECT, INSERT ON rfpilot.credit_rules, rfpilot.ai_model_prices TO rfpilot_catalog_writer;

-- Who changed the catalog or a rate, when, and why. Staff-only: no tenant reads it (no policy for
-- any other role), and it is never changed or removed.
CREATE TABLE rfpilot.catalog_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action text NOT NULL CHECK (action IN (
    'plan_created','plan_updated','draft_saved','draft_discarded','version_published',
    'organizations_moved','credit_rule_added','model_price_added'
  )),
  plan_key text,
  plan_version integer,
  actor_admin_id text NOT NULL CHECK (actor_admin_id ~ '^[a-f0-9]{24}$'),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX catalog_changes_created_idx ON rfpilot.catalog_changes(created_at DESC);
CREATE FUNCTION rfpilot.reject_catalog_change_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'catalog changes are a permanent record and cannot be changed or removed';
END $$;
CREATE TRIGGER catalog_changes_append_only BEFORE UPDATE OR DELETE ON rfpilot.catalog_changes
  FOR EACH ROW EXECUTE FUNCTION rfpilot.reject_catalog_change_mutation();
CREATE TRIGGER catalog_changes_no_truncate BEFORE TRUNCATE ON rfpilot.catalog_changes
  FOR EACH STATEMENT EXECUTE FUNCTION rfpilot.reject_plan_catalog_truncate();
ALTER TABLE rfpilot.catalog_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.catalog_changes FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON rfpilot.catalog_changes TO rfpilot_catalog_writer;
CREATE POLICY catalog_writer_read_changes ON rfpilot.catalog_changes FOR SELECT TO rfpilot_catalog_writer USING (true);
CREATE POLICY catalog_writer_add_changes ON rfpilot.catalog_changes FOR INSERT TO rfpilot_catalog_writer WITH CHECK (true);

-- The writer may add and change platform rows only. Tenant rows (a custom Enterprise credit rate)
-- are a per-organization staff write and wait for the owner's decision (D10).
CREATE POLICY catalog_writer_read_plans ON rfpilot.plans FOR SELECT TO rfpilot_catalog_writer USING (organization_id IS NULL);
CREATE POLICY catalog_writer_add_plans ON rfpilot.plans FOR INSERT TO rfpilot_catalog_writer WITH CHECK (organization_id IS NULL);
CREATE POLICY catalog_writer_change_plans ON rfpilot.plans FOR UPDATE TO rfpilot_catalog_writer
  USING (organization_id IS NULL) WITH CHECK (organization_id IS NULL);
CREATE POLICY catalog_writer_read_plan_versions ON rfpilot.plan_versions FOR SELECT TO rfpilot_catalog_writer USING (organization_id IS NULL);
CREATE POLICY catalog_writer_add_plan_versions ON rfpilot.plan_versions FOR INSERT TO rfpilot_catalog_writer WITH CHECK (organization_id IS NULL);
CREATE POLICY catalog_writer_change_plan_versions ON rfpilot.plan_versions FOR UPDATE TO rfpilot_catalog_writer
  USING (organization_id IS NULL) WITH CHECK (organization_id IS NULL);
-- Only a draft can be discarded; the trigger from 068 refuses deleting a published version.
CREATE POLICY catalog_writer_discard_plan_versions ON rfpilot.plan_versions FOR DELETE TO rfpilot_catalog_writer
  USING (organization_id IS NULL AND status = 'draft');
CREATE POLICY catalog_writer_read_credit_rules ON rfpilot.credit_rules FOR SELECT TO rfpilot_catalog_writer USING (organization_id IS NULL);
CREATE POLICY catalog_writer_add_credit_rules ON rfpilot.credit_rules FOR INSERT TO rfpilot_catalog_writer WITH CHECK (organization_id IS NULL);
CREATE POLICY catalog_writer_read_model_prices ON rfpilot.ai_model_prices FOR SELECT TO rfpilot_catalog_writer USING (organization_id IS NULL);
CREATE POLICY catalog_writer_add_model_prices ON rfpilot.ai_model_prices FOR INSERT TO rfpilot_catalog_writer WITH CHECK (organization_id IS NULL);

CREATE FUNCTION rfpilot.catalog_record(p_action text, p_plan_key text, p_version integer, p_actor text, p_reason text, p_detail jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO rfpilot.catalog_changes(action, plan_key, plan_version, actor_admin_id, reason, detail)
  VALUES (p_action, p_plan_key, p_version, p_actor, btrim(p_reason), COALESCE(p_detail, '{}'::jsonb));
$$;

CREATE FUNCTION rfpilot.catalog_create_plan(p_key text, p_name text, p_visibility text, p_sort_order integer, p_actor text, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid := gen_random_uuid();
BEGIN
  INSERT INTO rfpilot.plans(id, key, name, visibility, sort_order) VALUES (v_id, p_key, btrim(p_name), p_visibility, p_sort_order);
  PERFORM rfpilot.catalog_record('plan_created', p_key, NULL, p_actor, p_reason,
    jsonb_build_object('name', btrim(p_name), 'visibility', p_visibility, 'sortOrder', p_sort_order));
  RETURN v_id;
END $$;

-- Name, visibility, order, and retiring or bringing back a plan. The key never changes (068).
CREATE FUNCTION rfpilot.catalog_update_plan(p_key text, p_name text, p_visibility text, p_sort_order integer, p_retired boolean, p_actor text, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_before rfpilot.plans%ROWTYPE;
BEGIN
  SELECT * INTO v_before FROM rfpilot.plans WHERE key = p_key AND organization_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan % does not exist', p_key USING ERRCODE = 'no_data_found'; END IF;
  UPDATE rfpilot.plans SET
    name = btrim(p_name), visibility = p_visibility, sort_order = p_sort_order,
    retired_at = CASE WHEN p_retired THEN COALESCE(retired_at, now()) ELSE NULL END
  WHERE id = v_before.id;
  PERFORM rfpilot.catalog_record('plan_updated', p_key, NULL, p_actor, p_reason, jsonb_build_object(
    'before', jsonb_build_object('name', v_before.name, 'visibility', v_before.visibility, 'sortOrder', v_before.sort_order, 'retired', v_before.retired_at IS NOT NULL),
    'after', jsonb_build_object('name', btrim(p_name), 'visibility', p_visibility, 'sortOrder', p_sort_order, 'retired', p_retired)));
END $$;

-- The same checks as the API's (domain/planCatalogEdits.ts), so no caller can store or publish
-- what it would refuse. The key lists are the registry in domain/planCatalog.ts: a new limit or
-- feature kind needs a migration that adds it here too.
CREATE FUNCTION rfpilot.catalog_check_version(p_allowance_period text, p_limits jsonb, p_features jsonb)
RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE k text; v jsonb;
BEGIN
  IF p_allowance_period IS NULL OR p_allowance_period NOT IN ('lifetime','monthly') THEN
    RAISE EXCEPTION 'unknown allowance period' USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_typeof(p_limits) IS DISTINCT FROM 'object' OR jsonb_typeof(p_features) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'limits and features must be objects' USING ERRCODE = 'check_violation';
  END IF;
  FOREACH k IN ARRAY ARRAY['proposals','aiCredits','seats','teams'] LOOP
    IF NOT p_limits ? k THEN RAISE EXCEPTION 'limit % is not set', k USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  FOREACH k IN ARRAY ARRAY['vendorResponses','proposalIntelligence','sendToVendors','assistant','investmentGuidance','microsoftSso','support'] LOOP
    IF NOT p_features ? k THEN RAISE EXCEPTION 'feature % is not set', k USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
  FOR k, v IN SELECT * FROM jsonb_each(p_limits) LOOP
    IF NOT (jsonb_typeof(v) = 'null' OR (jsonb_typeof(v) = 'number' AND (v #>> '{}')::numeric >= 0
            AND (v #>> '{}')::numeric <= 10000000 AND (v #>> '{}')::numeric = trunc((v #>> '{}')::numeric))) THEN
      RAISE EXCEPTION 'limit % must be a whole number from 0 to 10,000,000, or unlimited', k USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  FOR k, v IN SELECT * FROM jsonb_each(p_features) LOOP
    IF jsonb_typeof(v) <> 'boolean' THEN RAISE EXCEPTION 'feature % must be on or off', k USING ERRCODE = 'check_violation'; END IF;
  END LOOP;
END $$;

-- A plan has at most one draft: saving changes it, or starts the next version.
CREATE FUNCTION rfpilot.catalog_save_draft(p_key text, p_allowance_period text, p_limits jsonb, p_features jsonb,
  p_price_monthly_cents integer, p_price_yearly_cents integer, p_currency text, p_note text, p_actor text, p_reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_plan uuid; v_draft uuid; v_version integer;
BEGIN
  PERFORM rfpilot.catalog_check_version(p_allowance_period, p_limits, p_features);
  SELECT id INTO v_plan FROM rfpilot.plans WHERE key = p_key AND organization_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan % does not exist', p_key USING ERRCODE = 'no_data_found'; END IF;
  SELECT id, version INTO v_draft, v_version FROM rfpilot.plan_versions WHERE plan_id = v_plan AND status = 'draft';
  IF FOUND THEN
    UPDATE rfpilot.plan_versions SET allowance_period = p_allowance_period, limits = p_limits, features = p_features,
      price_monthly_cents = p_price_monthly_cents, price_yearly_cents = p_price_yearly_cents, currency = p_currency, note = p_note
    WHERE id = v_draft;
  ELSE
    SELECT COALESCE(max(version), 0) + 1 INTO v_version FROM rfpilot.plan_versions WHERE plan_id = v_plan;
    INSERT INTO rfpilot.plan_versions(id, plan_id, version, status, allowance_period, limits, features,
      price_monthly_cents, price_yearly_cents, currency, note)
    VALUES (gen_random_uuid(), v_plan, v_version, 'draft', p_allowance_period, p_limits, p_features,
      p_price_monthly_cents, p_price_yearly_cents, p_currency, p_note);
  END IF;
  PERFORM rfpilot.catalog_record('draft_saved', p_key, v_version, p_actor, p_reason, jsonb_build_object(
    'allowancePeriod', p_allowance_period, 'limits', p_limits, 'features', p_features,
    'priceMonthlyCents', p_price_monthly_cents, 'priceYearlyCents', p_price_yearly_cents, 'currency', p_currency));
  RETURN v_version;
END $$;

CREATE FUNCTION rfpilot.catalog_discard_draft(p_key text, p_actor text, p_reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_version integer;
BEGIN
  DELETE FROM rfpilot.plan_versions v USING rfpilot.plans p
   WHERE v.plan_id = p.id AND p.key = p_key AND p.organization_id IS NULL AND v.status = 'draft'
  RETURNING v.version INTO v_version;
  IF v_version IS NULL THEN RAISE EXCEPTION 'plan % has no draft', p_key USING ERRCODE = 'no_data_found'; END IF;
  PERFORM rfpilot.catalog_record('draft_discarded', p_key, v_version, p_actor, p_reason, '{}'::jsonb);
  RETURN v_version;
END $$;

-- Publishes the plan's draft, which must be the version staff reviewed (p_version).
-- p_held: how many organizations the API held on their version first ("at_renewal"), recorded.
CREATE FUNCTION rfpilot.catalog_publish(p_key text, p_version integer, p_mode text, p_held integer, p_actor text, p_reason text)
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

-- Organizations live in MongoDB, so moving them is the API's; this only records it. A null
-- p_moved records a move that failed partway (some organizations may have moved).
CREATE FUNCTION rfpilot.catalog_record_move(p_key text, p_version integer, p_moved integer, p_actor text, p_reason text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT rfpilot.catalog_record('organizations_moved', p_key, p_version, p_actor, p_reason, jsonb_build_object('moved', p_moved, 'failed', p_moved IS NULL));
$$;

-- Rates are append-only (066): a change is a new row that applies from now or later, so usage
-- already recorded keeps the rate it was priced at.
CREATE FUNCTION rfpilot.catalog_add_credit_rule(p_feature text, p_unit text, p_credits numeric, p_effective_from timestamptz,
  p_reserve_credits integer, p_note text, p_actor text, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid := gen_random_uuid();
BEGIN
  IF p_effective_from < clock_timestamp() - interval '1 minute' THEN
    RAISE EXCEPTION 'a rate can only take effect from now or later' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO rfpilot.credit_rules(id, feature, unit, credits, effective_from, reserve_credits, note)
  VALUES (v_id, p_feature, p_unit, p_credits, GREATEST(p_effective_from, clock_timestamp()), COALESCE(p_reserve_credits, 0), p_note);
  PERFORM rfpilot.catalog_record('credit_rule_added', NULL, NULL, p_actor, p_reason, jsonb_build_object(
    'id', v_id, 'feature', p_feature, 'unit', p_unit, 'credits', p_credits, 'effectiveFrom', p_effective_from, 'reserveCredits', COALESCE(p_reserve_credits, 0)));
  RETURN v_id;
END $$;

CREATE FUNCTION rfpilot.catalog_add_model_price(p_provider text, p_model text, p_input_micros bigint, p_output_micros bigint,
  p_effective_from timestamptz, p_actor text, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid := gen_random_uuid();
BEGIN
  IF p_effective_from < clock_timestamp() - interval '1 minute' THEN
    RAISE EXCEPTION 'a price can only take effect from now or later' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO rfpilot.ai_model_prices(id, provider, model, input_micros_per_million, output_micros_per_million, effective_from)
  VALUES (v_id, p_provider, p_model, p_input_micros, p_output_micros, GREATEST(p_effective_from, clock_timestamp()));
  PERFORM rfpilot.catalog_record('model_price_added', NULL, NULL, p_actor, p_reason, jsonb_build_object(
    'id', v_id, 'provider', p_provider, 'model', p_model, 'inputMicrosPerMillion', p_input_micros,
    'outputMicrosPerMillion', p_output_micros, 'effectiveFrom', p_effective_from));
  RETURN v_id;
END $$;

CREATE FUNCTION rfpilot.catalog_history(p_limit integer)
RETURNS SETOF rfpilot.catalog_changes LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT * FROM rfpilot.catalog_changes ORDER BY created_at DESC, id DESC LIMIT LEAST(GREATEST(p_limit, 1), 200);
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'rfpilot.catalog_record(text,text,integer,text,text,jsonb)',
    'rfpilot.catalog_create_plan(text,text,text,integer,text,text)',
    'rfpilot.catalog_update_plan(text,text,text,integer,boolean,text,text)',
    'rfpilot.catalog_save_draft(text,text,jsonb,jsonb,integer,integer,text,text,text,text)',
    'rfpilot.catalog_discard_draft(text,text,text)',
    'rfpilot.catalog_publish(text,integer,text,integer,text,text)',
    'rfpilot.catalog_record_move(text,integer,integer,text,text)',
    'rfpilot.catalog_add_credit_rule(text,text,numeric,timestamptz,integer,text,text,text)',
    'rfpilot.catalog_add_model_price(text,text,bigint,bigint,timestamptz,text,text)',
    'rfpilot.catalog_history(integer)'
  ] LOOP
    -- Never PUBLIC (functions are executable by everyone by default): editors only, and the
    -- recording helper not even them, since only the writer's own functions call it.
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
    IF f NOT LIKE 'rfpilot.catalog_record(%' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO rfpilot_catalog_editor', f);
    END IF;
    EXECUTE format('ALTER FUNCTION %s OWNER TO rfpilot_catalog_writer', f);
  END LOOP;
  REVOKE EXECUTE ON FUNCTION rfpilot.catalog_check_version(text,jsonb,jsonb) FROM PUBLIC;
  ALTER FUNCTION rfpilot.catalog_check_version(text,jsonb,jsonb) OWNER TO rfpilot_catalog_writer;
END $$;
