-- Usage metering, phase 1 of subscriptions (workspace plan tasks/2026-12-08/subscriptions-and-usage-tracking.md).
-- Records which member started each live AI call, and adds the versioned credit rules and model
-- prices that turn AI usage into AI credits (what a customer's plan allows) and into money (what
-- RFPilot pays the provider). Nothing here enforces a limit; it only makes usage reportable.

-- The member whose action started the call. NULL for calls made before this migration and for
-- calls a system job makes on no member's behalf. Deliberately not named actor_external_user_id:
-- that name marks a row's owner for tenant moves (postgresTenantMove DOER_COLUMNS), and attempts
-- must keep following their run, not the member.
ALTER TABLE rfpilot.ai_provider_attempts
  ADD COLUMN requested_by_external_user_id varchar(24)
  CHECK (requested_by_external_user_id IS NULL OR requested_by_external_user_id ~ '^[0-9a-f]{24}$');
CREATE INDEX ai_provider_attempts_org_requester_time_idx
  ON rfpilot.ai_provider_attempts(organization_id, requested_by_external_user_id, created_at DESC);

-- How many credits one AI feature costs. A row with organization_id NULL is the platform rule;
-- an organization's own row (a custom Enterprise rate) wins over it. Rules are never edited:
-- a new rate is a new row with a later effective_from, so past usage keeps the rate it ran under.
CREATE TABLE rfpilot.credit_rules (
  id uuid PRIMARY KEY,
  organization_id uuid REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  feature text NOT NULL CHECK (feature IN (
    'proposal_context','proposal_draft','conversation_chat','vendor_response_analyze',
    'platform_assistant','vendor_requirement_facts'
  )),
  unit text NOT NULL CHECK (unit IN ('run','thousand_tokens')),
  credits numeric(12,3) NOT NULL CHECK (credits >= 0),
  effective_from timestamptz NOT NULL,
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX credit_rules_scope_feature_from_uq
  ON rfpilot.credit_rules(COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid), feature, effective_from);

-- What the provider charges per million tokens, in micro-dollars. Platform-wide only: never
-- shown to customers, used by RFPilot staff to compare AI cost with what an organization pays.
CREATE TABLE rfpilot.ai_model_prices (
  id uuid PRIMARY KEY,
  organization_id uuid CHECK (organization_id IS NULL) REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('openai')),
  model text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 200),
  input_micros_per_million bigint NOT NULL CHECK (input_micros_per_million >= 0),
  output_micros_per_million bigint NOT NULL CHECK (output_micros_per_million >= 0),
  effective_from timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model, effective_from)
);

CREATE FUNCTION rfpilot.guard_usage_rate_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only: add a row with a later effective_from', TG_TABLE_NAME; END $$;
CREATE TRIGGER credit_rules_immutable BEFORE UPDATE OR DELETE ON rfpilot.credit_rules
  FOR EACH ROW EXECUTE FUNCTION rfpilot.guard_usage_rate_immutable();
CREATE TRIGGER ai_model_prices_immutable BEFORE UPDATE OR DELETE ON rfpilot.ai_model_prices
  FOR EACH ROW EXECUTE FUNCTION rfpilot.guard_usage_rate_immutable();

-- A tenant reads the platform rates and its own; it can write none. Rates decide what a customer is
-- charged, so only migrations (and later a staff path running as the table owner) add them.
ALTER TABLE rfpilot.credit_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.credit_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read_credit_rules ON rfpilot.credit_rules FOR SELECT
  USING (organization_id IS NULL OR organization_id = rfpilot.current_organization_id());
ALTER TABLE rfpilot.ai_model_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.ai_model_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read_ai_model_prices ON rfpilot.ai_model_prices FOR SELECT
  USING (organization_id IS NULL OR organization_id = rfpilot.current_organization_id());

-- Draft platform rates sent to DXG on 2026-12-07, pending their confirmation (decision D1 in the
-- plan): 10 credits per chat reply. File reading and drafting are charged by tokens until page
-- counts are recorded for planner uploads; 1 credit per 1,000 tokens is a placeholder.
ALTER TABLE rfpilot.credit_rules NO FORCE ROW LEVEL SECURITY;
INSERT INTO rfpilot.credit_rules(id, organization_id, feature, unit, credits, effective_from, note) VALUES
  ('01930000-0000-7000-8000-000000000001', NULL, 'conversation_chat', 'run', 10, '2026-01-01T00:00:00Z', 'Draft rate pending DXG confirmation'),
  ('01930000-0000-7000-8000-000000000002', NULL, 'platform_assistant', 'run', 10, '2026-01-01T00:00:00Z', 'Draft rate pending DXG confirmation'),
  ('01930000-0000-7000-8000-000000000003', NULL, 'proposal_context', 'thousand_tokens', 1, '2026-01-01T00:00:00Z', 'Placeholder pending DXG confirmation'),
  ('01930000-0000-7000-8000-000000000004', NULL, 'proposal_draft', 'thousand_tokens', 1, '2026-01-01T00:00:00Z', 'Placeholder pending DXG confirmation'),
  ('01930000-0000-7000-8000-000000000005', NULL, 'vendor_response_analyze', 'thousand_tokens', 1, '2026-01-01T00:00:00Z', 'Placeholder pending DXG confirmation'),
  ('01930000-0000-7000-8000-000000000006', NULL, 'vendor_requirement_facts', 'thousand_tokens', 1, '2026-01-01T00:00:00Z', 'Placeholder pending DXG confirmation');
ALTER TABLE rfpilot.credit_rules FORCE ROW LEVEL SECURITY;
