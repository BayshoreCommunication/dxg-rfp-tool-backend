-- The API reads the catalog but falls back to its last loaded copy, or to the built-in plans, when it
-- can't: rolling this back alone leaves plans as they were defined in code before 068.
DROP POLICY IF EXISTS tenant_read_plan_versions ON rfpilot.plan_versions;
DROP POLICY IF EXISTS tenant_read_plans ON rfpilot.plans;
DROP TRIGGER IF EXISTS plan_versions_published_immutable ON rfpilot.plan_versions;
DROP FUNCTION IF EXISTS rfpilot.guard_published_plan_version();
DROP TRIGGER IF EXISTS plan_versions_no_truncate ON rfpilot.plan_versions;
DROP TRIGGER IF EXISTS plans_no_truncate ON rfpilot.plans;
DROP TRIGGER IF EXISTS plans_identity_fixed ON rfpilot.plans;
DROP FUNCTION IF EXISTS rfpilot.reject_plan_catalog_truncate();
DROP FUNCTION IF EXISTS rfpilot.guard_plan_identity();
DROP TABLE IF EXISTS rfpilot.plan_versions;
DROP TABLE IF EXISTS rfpilot.plans;
