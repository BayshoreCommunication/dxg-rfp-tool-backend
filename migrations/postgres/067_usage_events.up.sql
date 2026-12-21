-- Usage events and balances, phase 1b of subscriptions (workspace plan
-- tasks/2026-12-08/subscriptions-and-usage-tracking.md). One append-only record of what each
-- organization used (AI credits, proposals created, staff credit adjustments) and a running total per
-- billing period, so plan limits, the dashboard, admin and billing all read the same numbers.
-- Nothing here enforces a limit.

-- Credits held while an AI call is in flight, so a later limit check counts calls that have not
-- finished. Held credits are never stored as a running total: they are the sum over this
-- organization's recent unsettled attempts, so a crashed worker can't leave credits held forever.
ALTER TABLE rfpilot.ai_provider_attempts
  ADD COLUMN reserved_credits integer NOT NULL DEFAULT 0 CHECK (reserved_credits >= 0);
CREATE INDEX ai_provider_attempts_org_pending_idx
  ON rfpilot.ai_provider_attempts(organization_id, created_at) WHERE state IN ('pending_call','orphaned');
-- Credits a succeeded attempt was charged, set with its usage event; NULL until charged. It lives
-- on the attempt so it moves with the run in a tenant move: a moved run is never charged again.
ALTER TABLE rfpilot.ai_provider_attempts
  ADD COLUMN charged_credits integer CHECK (charged_credits IS NULL OR charged_credits >= 0);

-- How many credits to hold for a token-priced feature before its call, when the tokens it will use
-- are not yet known. A per-run feature holds its run price. Adding a column changes no row, so the
-- append-only trigger on credit_rules does not fire; existing rules hold nothing until a new rule
-- version sets an estimate.
ALTER TABLE rfpilot.credit_rules
  ADD COLUMN reserve_credits integer NOT NULL DEFAULT 0 CHECK (reserve_credits >= 0);

-- One row per thing an organization used. source_ref names what caused it (an AI attempt, a
-- proposal, a staff request) and is unique across organizations, so a retried write never counts
-- twice, nor does a proposal or attempt that a tenant move took to another organization.
-- The member column is deliberately not actor_external_user_id: that name marks a row's owner for
-- tenant moves, and usage stays with the organization that used it.
CREATE TABLE rfpilot.usage_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN ('ai_run','proposal_created','staff_adjustment')),
  feature text CHECK (feature IS NULL OR feature IN (
    'proposal_context','proposal_draft','conversation_chat','vendor_response_analyze',
    'platform_assistant','vendor_requirement_facts'
  )),
  member_external_user_id varchar(24)
    CHECK (member_external_user_id IS NULL OR member_external_user_id ~ '^[0-9a-f]{24}$'),
  quantity bigint NOT NULL CHECK (quantity >= 0),
  credits integer NOT NULL,
  credit_rule_id uuid REFERENCES rfpilot.credit_rules(id) ON DELETE RESTRICT,
  period_start date NOT NULL CHECK (extract(day FROM period_start) = 1),
  source_ref text NOT NULL CHECK (char_length(source_ref) BETWEEN 1 AND 200),
  recorded_by_staff_user_id varchar(24)
    CHECK (recorded_by_staff_user_id IS NULL OR recorded_by_staff_user_id ~ '^[0-9a-f]{24}$'),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_ref),
  CHECK ((event_type = 'ai_run') = (feature IS NOT NULL)),
  CHECK (event_type = 'staff_adjustment' OR credits >= 0),
  CHECK (event_type <> 'proposal_created' OR credits = 0),
  CHECK ((event_type = 'staff_adjustment') = (recorded_by_staff_user_id IS NOT NULL)),
  CHECK (event_type <> 'staff_adjustment' OR (note IS NOT NULL AND credits <> 0))
);
CREATE INDEX usage_events_org_period_idx ON rfpilot.usage_events(organization_id, period_start, event_type);

CREATE FUNCTION rfpilot.reject_usage_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'usage_events is append-only: record a staff_adjustment to correct usage'; END $$;
CREATE TRIGGER usage_events_no_mutation BEFORE UPDATE OR DELETE ON rfpilot.usage_events
  FOR EACH ROW EXECUTE FUNCTION rfpilot.reject_usage_event_mutation();

-- Running totals for one organization and one calendar month (UTC), changed in the same transaction
-- as each usage event, so they always equal the sum of that period's events. Billing periods that
-- follow the Stripe subscription replace calendar months in phase 3.
CREATE TABLE rfpilot.usage_balances (
  organization_id uuid NOT NULL REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  period_start date NOT NULL CHECK (extract(day FROM period_start) = 1),
  proposals_created integer NOT NULL DEFAULT 0 CHECK (proposals_created >= 0),
  credits_consumed bigint NOT NULL DEFAULT 0 CHECK (credits_consumed >= 0),
  credits_adjusted bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, period_start)
);

ALTER TABLE rfpilot.usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_usage_events ON rfpilot.usage_events
  USING (organization_id = rfpilot.current_organization_id())
  WITH CHECK (organization_id = rfpilot.current_organization_id());
ALTER TABLE rfpilot.usage_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.usage_balances FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_usage_balances ON rfpilot.usage_balances
  USING (organization_id = rfpilot.current_organization_id())
  WITH CHECK (organization_id = rfpilot.current_organization_id());
