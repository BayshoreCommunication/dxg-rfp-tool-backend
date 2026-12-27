-- Emails to an organization's Owner (subscriptions phase 4d): 80% and 100% of the proposals or AI
-- credits the plan includes, a failed payment, a plan change. One row per notice and organization,
-- so each email goes out once however often the hourly check or Stripe's retries see the same thing.
-- Rows hold no contact details or Stripe ids: the recipient is looked up when the email is sent.

CREATE TABLE rfpilot.owner_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES rfpilot.organizations(id) ON DELETE RESTRICT,
  notice_key text NOT NULL CHECK (char_length(notice_key) BETWEEN 3 AND 200),
  kind text NOT NULL CHECK (kind IN ('usage_80','usage_100','payment_failed','plan_changed')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND pg_column_size(payload) <= 4096),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','skipped','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 20),
  last_error text CHECK (last_error IS NULL OR last_error ~ '^[A-Z_]{2,60}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_at timestamptz,
  sent_at timestamptz,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, notice_key)
);
CREATE INDEX owner_notices_org_open_idx ON rfpilot.owner_notices(organization_id, created_at)
  WHERE status IN ('pending','sending','failed');

ALTER TABLE rfpilot.owner_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE rfpilot.owner_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_owner_notices ON rfpilot.owner_notices
  USING (organization_id = rfpilot.current_organization_id())
  WITH CHECK (organization_id = rfpilot.current_organization_id());
