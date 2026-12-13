-- The live AI attempt ledger writes reserved_credits and usage_events: never roll this back on its
-- own while code that writes them is deployed, or every live AI call fails to record and is refused.
DROP POLICY IF EXISTS tenant_usage_balances ON rfpilot.usage_balances;
DROP POLICY IF EXISTS tenant_usage_events ON rfpilot.usage_events;
DROP TABLE IF EXISTS rfpilot.usage_balances;
DROP TRIGGER IF EXISTS usage_events_no_mutation ON rfpilot.usage_events;
DROP FUNCTION IF EXISTS rfpilot.reject_usage_event_mutation();
DROP TABLE IF EXISTS rfpilot.usage_events;
ALTER TABLE rfpilot.credit_rules DROP COLUMN IF EXISTS reserve_credits;
DROP INDEX IF EXISTS rfpilot.ai_provider_attempts_org_pending_idx;
ALTER TABLE rfpilot.ai_provider_attempts DROP COLUMN IF EXISTS charged_credits;
ALTER TABLE rfpilot.ai_provider_attempts DROP COLUMN IF EXISTS reserved_credits;
