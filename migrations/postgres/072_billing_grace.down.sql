DROP FUNCTION IF EXISTS rfpilot.catalog_set_grace_days(integer,text,text);
ALTER TABLE rfpilot.catalog_changes DROP CONSTRAINT catalog_changes_action_check;
-- Rows recorded since 072 keep their action; the restored check applies to new rows only.
ALTER TABLE rfpilot.catalog_changes ADD CONSTRAINT catalog_changes_action_check CHECK (action IN (
  'plan_created','plan_updated','draft_saved','draft_discarded','version_published',
  'organizations_moved','credit_rule_added','model_price_added','enforcement_changed',
  'stripe_price_recorded'
)) NOT VALID;
DROP TABLE IF EXISTS rfpilot.billing_settings;
DROP FUNCTION IF EXISTS rfpilot.reject_billing_settings_rows();
