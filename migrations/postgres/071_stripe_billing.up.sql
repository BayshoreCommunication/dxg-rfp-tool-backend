-- Stripe billing, test mode first (subscriptions phase 3a).
--
-- 1. The Stripe price of each published plan version, monthly and yearly. Platform rows only, like
--    the catalog: tenants read them (checkout and the webhook map a price to a plan version), and
--    only the catalog writer's function adds them. A row is never changed or removed: Stripe
--    prices can't change either, so a new price is a new plan version.
-- 2. The Stripe events received for an organization, so a retried webhook is applied once. Tenant
--    rows. They hold Stripe ids, the event type and what was done with it: never card, address or
--    invoice details.

CREATE TABLE rfpilot.plan_version_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid CHECK (organization_id IS NULL) REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  plan_version_id uuid NOT NULL REFERENCES rfpilot.plan_versions(id) ON DELETE RESTRICT,
  billing_interval text NOT NULL CHECK (billing_interval IN ('month','year')),
  stripe_product_id text NOT NULL CHECK (stripe_product_id ~ '^prod_[A-Za-z0-9]{1,250}$'),
  stripe_price_id text NOT NULL UNIQUE CHECK (stripe_price_id ~ '^price_[A-Za-z0-9]{1,250}$'),
  unit_amount_cents integer NOT NULL CHECK (unit_amount_cents >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  livemode boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (plan_version_id, billing_interval, livemode)
);

CREATE FUNCTION rfpilot.reject_plan_version_price_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'a plan version''s Stripe price never changes: publish a new version'; END $$;
CREATE TRIGGER plan_version_prices_no_mutation BEFORE UPDATE OR DELETE ON rfpilot.plan_version_prices
  FOR EACH ROW EXECUTE FUNCTION rfpilot.reject_plan_version_price_mutation();
CREATE TRIGGER plan_version_prices_no_truncate BEFORE TRUNCATE ON rfpilot.plan_version_prices
  FOR EACH STATEMENT EXECUTE FUNCTION rfpilot.reject_plan_version_price_mutation();

ALTER TABLE rfpilot.plan_version_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.plan_version_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read_plan_version_prices ON rfpilot.plan_version_prices FOR SELECT
  USING (organization_id IS NULL OR organization_id = rfpilot.current_organization_id());
GRANT SELECT, INSERT ON rfpilot.plan_version_prices TO rfpilot_catalog_writer;
CREATE POLICY catalog_writer_read_plan_version_prices ON rfpilot.plan_version_prices FOR SELECT TO rfpilot_catalog_writer
  USING (organization_id IS NULL);
CREATE POLICY catalog_writer_add_plan_version_prices ON rfpilot.plan_version_prices FOR INSERT TO rfpilot_catalog_writer
  WITH CHECK (organization_id IS NULL);

ALTER TABLE rfpilot.catalog_changes DROP CONSTRAINT catalog_changes_action_check;
ALTER TABLE rfpilot.catalog_changes ADD CONSTRAINT catalog_changes_action_check CHECK (action IN (
  'plan_created','plan_updated','draft_saved','draft_discarded','version_published',
  'organizations_moved','credit_rule_added','model_price_added','enforcement_changed',
  'stripe_price_recorded'
));

-- Records a Stripe price staff created for a published version. The price must match the version:
-- same amount and currency, published, and the interval's price set. Recording the same price
-- twice is a no-op, so a retried "Create Stripe prices" is safe.
CREATE FUNCTION rfpilot.catalog_record_stripe_price(
  p_key text, p_version integer, p_interval text, p_product text, p_price text,
  p_amount integer, p_currency text, p_livemode boolean, p_actor text, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_id uuid; v_status text; v_expected integer; v_currency text; v_existing text;
BEGIN
  IF p_interval IS NULL OR p_interval NOT IN ('month','year') THEN
    RAISE EXCEPTION 'unknown billing interval' USING ERRCODE = 'check_violation';
  END IF;
  SELECT v.id, v.status, CASE p_interval WHEN 'month' THEN v.price_monthly_cents ELSE v.price_yearly_cents END, v.currency
    INTO v_id, v_status, v_expected, v_currency
    FROM rfpilot.plan_versions v JOIN rfpilot.plans p ON p.id = v.plan_id
   WHERE p.key = p_key AND v.version = p_version AND v.organization_id IS NULL AND p.organization_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan version % v% is not set', p_key, p_version USING ERRCODE = 'no_data_found'; END IF;
  IF v_status <> 'published' THEN
    RAISE EXCEPTION 'only a published version has a Stripe price' USING ERRCODE = 'check_violation';
  END IF;
  IF v_expected IS NULL OR v_expected <> p_amount OR v_currency <> p_currency THEN
    RAISE EXCEPTION 'the Stripe price does not match the version''s price' USING ERRCODE = 'check_violation';
  END IF;
  SELECT stripe_price_id INTO v_existing FROM rfpilot.plan_version_prices
   WHERE plan_version_id = v_id AND billing_interval = p_interval AND livemode = p_livemode;
  IF FOUND THEN
    IF v_existing = p_price THEN RETURN; END IF;
    RAISE EXCEPTION 'this version already has a different Stripe price' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO rfpilot.plan_version_prices(plan_version_id, billing_interval, stripe_product_id, stripe_price_id,
      unit_amount_cents, currency, livemode)
    VALUES (v_id, p_interval, p_product, p_price, p_amount, p_currency, p_livemode);
  PERFORM rfpilot.catalog_record('stripe_price_recorded', p_key, p_version, p_actor, p_reason,
    jsonb_build_object('interval', p_interval, 'price', p_price, 'livemode', p_livemode));
END $$;
REVOKE EXECUTE ON FUNCTION rfpilot.catalog_record_stripe_price(text,integer,text,text,text,integer,text,boolean,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rfpilot.catalog_record_stripe_price(text,integer,text,text,text,integer,text,boolean,text,text) TO rfpilot_catalog_editor;
ALTER FUNCTION rfpilot.catalog_record_stripe_price(text,integer,text,text,text,integer,text,boolean,text,text) OWNER TO rfpilot_catalog_writer;

CREATE TABLE rfpilot.billing_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  stripe_event_id text NOT NULL UNIQUE CHECK (stripe_event_id ~ '^evt_[A-Za-z0-9]{1,250}$'),
  event_type text NOT NULL CHECK (event_type ~ '^[a-z_.]{3,80}$'),
  stripe_object_id text CHECK (stripe_object_id IS NULL OR stripe_object_id ~ '^[a-z]{2,6}_[A-Za-z0-9]{1,250}$'),
  livemode boolean NOT NULL,
  outcome text NOT NULL DEFAULT 'received' CHECK (outcome IN ('received','applied','ignored')),
  detail text CHECK (detail IS NULL OR char_length(detail) BETWEEN 1 AND 200),
  stripe_created_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  applied_at timestamptz,
  CHECK ((outcome = 'received') = (applied_at IS NULL))
);
CREATE INDEX billing_events_org_time_idx ON rfpilot.billing_events(organization_id, received_at DESC);

-- An event is recorded once and then only marked done: its ids, type and times never change, and
-- it is never removed.
CREATE FUNCTION rfpilot.guard_billing_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'billing_events are never removed'; END IF;
  IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id OR NEW.stripe_event_id <> OLD.stripe_event_id
     OR NEW.event_type <> OLD.event_type OR NEW.stripe_object_id IS DISTINCT FROM OLD.stripe_object_id
     OR NEW.livemode <> OLD.livemode OR NEW.stripe_created_at <> OLD.stripe_created_at OR NEW.received_at <> OLD.received_at
     OR OLD.outcome <> 'received' THEN
    RAISE EXCEPTION 'a billing event is only marked done, once';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER billing_events_guard BEFORE UPDATE OR DELETE ON rfpilot.billing_events
  FOR EACH ROW EXECUTE FUNCTION rfpilot.guard_billing_event();

ALTER TABLE rfpilot.billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.billing_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_billing_events ON rfpilot.billing_events
  USING (organization_id = rfpilot.current_organization_id())
  WITH CHECK (organization_id = rfpilot.current_organization_id());
