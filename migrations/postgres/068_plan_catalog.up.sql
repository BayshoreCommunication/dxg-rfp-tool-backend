-- Plan catalog, phase 2a of subscriptions (workspace plan
-- tasks/2026-12-08/subscriptions-and-usage-tracking.md). Plans, their limits and their features are
-- data RFPilot staff manage, not values in code. Code (src/modules/entitlements/domain/planCatalog.ts)
-- defines only which limits and features exist; every number and switch is here.

-- A plan: what customers see by name. Its limits and features are in its versions.
CREATE TABLE rfpilot.plans (
  id uuid PRIMARY KEY,
  organization_id uuid CHECK (organization_id IS NULL) REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  key text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  visibility text NOT NULL CHECK (visibility IN ('public','hidden')),
  sort_order integer NOT NULL DEFAULT 0,
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One version of a plan. A draft can change; a published version never does, so an organization on
-- it keeps exactly what it was sold. A change is a new version. limits maps each limit key to a
-- whole number or null (unlimited); features maps each feature key to true or false. A key missing
-- from either is off, or 0: a missing value never unlocks anything.
CREATE TABLE rfpilot.plan_versions (
  id uuid PRIMARY KEY,
  organization_id uuid CHECK (organization_id IS NULL) REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  plan_id uuid NOT NULL REFERENCES rfpilot.plans(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (status IN ('draft','published')),
  allowance_period text NOT NULL CHECK (allowance_period IN ('lifetime','monthly')),
  limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
  features jsonb NOT NULL CHECK (jsonb_typeof(features) = 'object'),
  price_monthly_cents integer CHECK (price_monthly_cents IS NULL OR price_monthly_cents >= 0),
  price_yearly_cents integer CHECK (price_yearly_cents IS NULL OR price_yearly_cents >= 0),
  currency char(3) NOT NULL DEFAULT 'usd' CHECK (currency ~ '^[a-z]{3}$'),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id, version),
  CHECK ((status = 'published') = (published_at IS NOT NULL))
);

CREATE FUNCTION rfpilot.guard_published_plan_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'published' THEN
    RAISE EXCEPTION 'plan version % of plan % is published and cannot change: draft a new version', OLD.version, OLD.plan_id;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER plan_versions_published_immutable BEFORE UPDATE OR DELETE ON rfpilot.plan_versions
  FOR EACH ROW EXECUTE FUNCTION rfpilot.guard_published_plan_version();

-- Organizations refer to a plan by its key (Organization.plan in MongoDB), so a plan's key never
-- changes and a plan is never deleted: renaming or removing one would silently move organizations to
-- another plan or to the free trial. A plan that is no longer sold is retired instead.
CREATE FUNCTION rfpilot.guard_plan_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.key = OLD.key AND NEW.id = OLD.id THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'plan % cannot be renamed or removed: retire it instead', OLD.key;
END $$;
CREATE TRIGGER plans_identity_fixed BEFORE UPDATE OR DELETE ON rfpilot.plans
  FOR EACH ROW EXECUTE FUNCTION rfpilot.guard_plan_identity();
CREATE FUNCTION rfpilot.reject_plan_catalog_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the plan catalog cannot be truncated';
END $$;
CREATE TRIGGER plans_no_truncate BEFORE TRUNCATE ON rfpilot.plans
  FOR EACH STATEMENT EXECUTE FUNCTION rfpilot.reject_plan_catalog_truncate();
CREATE TRIGGER plan_versions_no_truncate BEFORE TRUNCATE ON rfpilot.plan_versions
  FOR EACH STATEMENT EXECUTE FUNCTION rfpilot.reject_plan_catalog_truncate();

-- Tenants read the catalog and write none of it, as for credit rules: a plan decides what a customer
-- may do. Staff manage it through a path running as the table owner (phase 2b).
ALTER TABLE rfpilot.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read_plans ON rfpilot.plans FOR SELECT
  USING (organization_id IS NULL OR organization_id = rfpilot.current_organization_id());
ALTER TABLE rfpilot.plan_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.plan_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read_plan_versions ON rfpilot.plan_versions FOR SELECT
  USING (organization_id IS NULL OR organization_id = rfpilot.current_organization_id());

-- Version 1 of today's two plans, exactly as the code defined them, so no organization's access
-- changes. Limits and features that nothing enforces yet (AI credits, seats, teams and the newer
-- features) are recorded for phase 2c. The four paid plans are hidden drafts with the prices and
-- allowances sent to DXG on 2026-12-07, pending confirmation (D1); nobody can be put on a draft.
ALTER TABLE rfpilot.plans NO FORCE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.plan_versions NO FORCE ROW LEVEL SECURITY;
INSERT INTO rfpilot.plans(id, key, name, visibility, sort_order) VALUES
  ('01930000-0000-7000-8000-000000000101', 'free_trial', 'Free trial', 'public', 0),
  ('01930000-0000-7000-8000-000000000102', 'full_access', 'Full access', 'hidden', 90),
  ('01930000-0000-7000-8000-000000000103', 'starter', 'Starter', 'hidden', 10),
  ('01930000-0000-7000-8000-000000000104', 'professional', 'Professional', 'hidden', 20),
  ('01930000-0000-7000-8000-000000000105', 'business', 'Business', 'hidden', 30),
  ('01930000-0000-7000-8000-000000000106', 'enterprise', 'Enterprise', 'hidden', 40);
INSERT INTO rfpilot.plan_versions(id, plan_id, version, status, allowance_period, limits, features,
    price_monthly_cents, price_yearly_cents, note, published_at) VALUES
  ('01930000-0000-7000-8000-000000000201', '01930000-0000-7000-8000-000000000101', 1, 'published', 'lifetime',
   '{"proposals":2,"aiCredits":1000,"seats":2,"teams":1}',
   '{"vendorResponses":false,"proposalIntelligence":false,"sendToVendors":false,"assistant":true,"investmentGuidance":false,"microsoftSso":false,"support":false}',
   0, 0, 'The free trial as defined in code before the catalog (2 RFPs in total)', '2026-12-13T00:00:00Z'),
  ('01930000-0000-7000-8000-000000000202', '01930000-0000-7000-8000-000000000102', 1, 'published', 'lifetime',
   '{"proposals":null,"aiCredits":null,"seats":null,"teams":null}',
   '{"vendorResponses":true,"proposalIntelligence":true,"sendToVendors":true,"assistant":true,"investmentGuidance":true,"microsoftSso":true,"support":true}',
   NULL, NULL, 'Full access as defined in code before the catalog, assigned by staff', '2026-12-13T00:00:00Z'),
  ('01930000-0000-7000-8000-000000000203', '01930000-0000-7000-8000-000000000103', 1, 'draft', 'monthly',
   '{"proposals":5,"aiCredits":5000,"seats":5,"teams":1}',
   '{"vendorResponses":true,"proposalIntelligence":true,"sendToVendors":true,"assistant":true,"investmentGuidance":true,"microsoftSso":false,"support":true}',
   9900, 99000, 'Draft sent to DXG 2026-12-07, pending confirmation', NULL),
  ('01930000-0000-7000-8000-000000000204', '01930000-0000-7000-8000-000000000104', 1, 'draft', 'monthly',
   '{"proposals":15,"aiCredits":20000,"seats":15,"teams":3}',
   '{"vendorResponses":true,"proposalIntelligence":true,"sendToVendors":true,"assistant":true,"investmentGuidance":true,"microsoftSso":false,"support":true}',
   24900, 249000, 'Draft sent to DXG 2026-12-07, pending confirmation', NULL),
  ('01930000-0000-7000-8000-000000000205', '01930000-0000-7000-8000-000000000105', 1, 'draft', 'monthly',
   '{"proposals":40,"aiCredits":60000,"seats":50,"teams":10}',
   '{"vendorResponses":true,"proposalIntelligence":true,"sendToVendors":true,"assistant":true,"investmentGuidance":true,"microsoftSso":true,"support":true}',
   59900, 599000, 'Draft sent to DXG 2026-12-07, pending confirmation', NULL),
  ('01930000-0000-7000-8000-000000000206', '01930000-0000-7000-8000-000000000106', 1, 'draft', 'monthly',
   '{"proposals":null,"aiCredits":null,"seats":null,"teams":null}',
   '{"vendorResponses":true,"proposalIntelligence":true,"sendToVendors":true,"assistant":true,"investmentGuidance":true,"microsoftSso":true,"support":true}',
   NULL, NULL, 'Draft: Enterprise limits and price are agreed per organization', NULL);
ALTER TABLE rfpilot.plan_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.plans FORCE ROW LEVEL SECURITY;
