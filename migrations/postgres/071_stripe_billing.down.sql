DROP TABLE IF EXISTS rfpilot.billing_events;
DROP FUNCTION IF EXISTS rfpilot.guard_billing_event();
DROP FUNCTION IF EXISTS rfpilot.catalog_record_stripe_price(text,integer,text,text,text,integer,text,boolean,text,text);
ALTER TABLE rfpilot.catalog_changes DROP CONSTRAINT catalog_changes_action_check;
-- Rows recorded since 071 keep their action; the restored check applies to new rows only.
ALTER TABLE rfpilot.catalog_changes ADD CONSTRAINT catalog_changes_action_check CHECK (action IN (
  'plan_created','plan_updated','draft_saved','draft_discarded','version_published',
  'organizations_moved','credit_rule_added','model_price_added','enforcement_changed'
)) NOT VALID;
DROP TABLE IF EXISTS rfpilot.plan_version_prices;
DROP FUNCTION IF EXISTS rfpilot.reject_plan_version_price_mutation();
