-- The live AI attempt ledger writes requested_by_external_user_id: never roll this back on its own
-- while code that writes it is deployed, or every live AI call fails to record and is refused.
DROP POLICY IF EXISTS tenant_read_ai_model_prices ON rfpilot.ai_model_prices;
DROP POLICY IF EXISTS tenant_read_credit_rules ON rfpilot.credit_rules;
DROP TRIGGER IF EXISTS ai_model_prices_immutable ON rfpilot.ai_model_prices;
DROP TRIGGER IF EXISTS credit_rules_immutable ON rfpilot.credit_rules;
DROP FUNCTION IF EXISTS rfpilot.guard_usage_rate_immutable();
DROP TABLE IF EXISTS rfpilot.ai_model_prices;
DROP TABLE IF EXISTS rfpilot.credit_rules;
DROP INDEX IF EXISTS rfpilot.ai_provider_attempts_org_requester_time_idx;
ALTER TABLE rfpilot.ai_provider_attempts DROP COLUMN IF EXISTS requested_by_external_user_id;
