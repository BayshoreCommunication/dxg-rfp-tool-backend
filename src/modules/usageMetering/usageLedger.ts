import type { PoolClient } from "pg";
import { v7 as uuidv7 } from "uuid";
import { withPostgresTransaction } from "../../../config/postgres";
import {
  attemptCredits,
  creditsToHold,
  periodStartOf,
  ruleFor,
  UsageMeteringError,
  type CreditRule,
  type UsageFeature,
} from "./domain";

/* The usage ledger (subscriptions phase 1b): one append-only usage event per thing an organization
   used, and a running total per period changed in the same transaction. Every function that takes a
   client expects the organization to be set as the tenant on it already, so RLS limits it. */

export type UsageEventInput = {
  organizationId: string;
  eventType: "ai_run" | "proposal_created" | "staff_adjustment";
  feature?: UsageFeature | null;
  memberUserMongoId?: string | null;
  quantity: number;
  credits: number;
  creditRuleId?: string | null;
  sourceRef: string;
  staffUserMongoId?: string | null;
  note?: string | null;
  occurredAt: Date;
};

const MONGO_ID = /^[0-9a-f]{24}$/;
const mongoIdOrNull = (value: string | null | undefined): string | null => (value && MONGO_ID.test(value) ? value : null);

/** Records one usage event and adds it to its period's balance. Returns false, changing nothing,
    when an event with the same source was already recorded, in this organization or (before a tenant
    move) another, so a retried write never counts twice. Source refs are built from server ids. */
export const recordUsageEvent = async (c: PoolClient, event: UsageEventInput): Promise<boolean> => {
  const periodStart = periodStartOf(event.occurredAt);
  const inserted = await c.query(
    `INSERT INTO rfpilot.usage_events(id,organization_id,event_type,feature,member_external_user_id,quantity,credits,
       credit_rule_id,period_start,source_ref,recorded_by_staff_user_id,note,occurred_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (source_ref) DO NOTHING`,
    [
      uuidv7(), event.organizationId, event.eventType, event.feature ?? null, mongoIdOrNull(event.memberUserMongoId),
      event.quantity, event.credits, event.creditRuleId ?? null, periodStart, event.sourceRef,
      event.staffUserMongoId ?? null, event.note ?? null, event.occurredAt,
    ],
  );
  if (!inserted.rowCount) return false;
  const proposals = event.eventType === "proposal_created" ? event.quantity : 0;
  const consumed = event.eventType === "ai_run" ? event.credits : 0;
  const adjusted = event.eventType === "staff_adjustment" ? event.credits : 0;
  await c.query(
    `INSERT INTO rfpilot.usage_balances(organization_id,period_start,proposals_created,credits_consumed,credits_adjusted)
     VALUES($1,$2,$3,$4,$5)
     ON CONFLICT (organization_id, period_start) DO UPDATE SET
       proposals_created = usage_balances.proposals_created + EXCLUDED.proposals_created,
       credits_consumed = usage_balances.credits_consumed + EXCLUDED.credits_consumed,
       credits_adjusted = usage_balances.credits_adjusted + EXCLUDED.credits_adjusted,
       updated_at = now()`,
    [event.organizationId, periodStart, proposals, consumed, adjusted],
  );
  return true;
};

const loadRules = async (c: PoolClient, organizationId: string, feature: UsageFeature): Promise<CreditRule[]> => {
  const rows = await c.query<{ id: string; scoped: boolean; unit: "run" | "thousand_tokens"; credits: string; reserve_credits: number; effective_from: Date }>(
    `SELECT id, organization_id IS NOT NULL AS scoped, unit, credits, reserve_credits, effective_from
       FROM rfpilot.credit_rules WHERE (organization_id IS NULL OR organization_id=$1) AND feature=$2`,
    [organizationId, feature],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    organizationScoped: row.scoped,
    feature,
    unit: row.unit,
    credits: Number(row.credits),
    reserveCredits: Number(row.reserve_credits),
    effectiveFrom: new Date(row.effective_from),
  }));
};

const sourceRefOf = (attemptId: string) => `ai_attempt:${attemptId}`;

/** Serializes the provider attempts of one AI run, for the rest of the transaction: numbering them,
    and charging their usage. */
export const lockAiRun = async (c: PoolClient, feature: UsageFeature, runId: string): Promise<void> => {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [feature, runId]);
};

type AttemptRow = {
  id: string; state: string; tokens: string; updated_at: Date; requester: string | null; charged: boolean;
};

const runAttempts = async (c: PoolClient, organizationId: string, feature: UsageFeature, runId: string) =>
  (await c.query<AttemptRow>(
    `SELECT id, state, (coalesce(input_tokens,0) + coalesce(output_tokens,0))::bigint AS tokens, updated_at,
            requested_by_external_user_id AS requester, (charged_credits IS NOT NULL) AS charged
       FROM rfpilot.ai_provider_attempts
      WHERE organization_id=$1 AND run_type=$2 AND run_id=$3
      ORDER BY attempt_number`,
    [organizationId, feature, runId],
  )).rows;

/** Credits to hold for a provider call about to start. Called inside the attempt's own transaction,
    after the run's attempt lock is taken. */
export const creditsToReserve = async (
  c: PoolClient,
  input: { organizationId: string; feature: UsageFeature; runId: string; at: Date },
): Promise<number> => {
  const rule = ruleFor(await loadRules(c, input.organizationId, input.feature), input.feature, input.at);
  if (!rule) return 0;
  const attempts = rule.unit === "run" ? await runAttempts(c, input.organizationId, input.feature, input.runId) : [];
  return creditsToHold(rule, attempts.some((attempt) => attempt.charged));
};

/** Records the usage of one succeeded provider attempt, at most once. The run's attempt lock must be
    held, so attempts of one run are charged one at a time. The run is priced by the rule in effect
    when it first succeeded, and its member is the one who started its first attempt. */
export const recordAiAttemptUsage = async (
  c: PoolClient,
  input: { organizationId: string; feature: UsageFeature; runId: string; attemptId: string },
): Promise<boolean> => {
  const attempts = await runAttempts(c, input.organizationId, input.feature, input.runId);
  const attempt = attempts.find((row) => row.id === input.attemptId);
  if (!attempt || attempt.state !== "succeeded" || attempt.charged) return false;
  const succeeded = attempts.filter((row) => row.state === "succeeded");
  const firstSucceededAt = new Date(Math.min(...succeeded.map((row) => new Date(row.updated_at).getTime())));
  const rule = ruleFor(await loadRules(c, input.organizationId, input.feature), input.feature, firstSucceededAt);
  const charged = succeeded.filter((row) => row.charged);
  const attemptTokens = Number(attempt.tokens);
  const credits = attemptCredits({
    rule,
    firstSucceededAt,
    chargedTokens: charged.reduce((sum, row) => sum + Number(row.tokens), 0),
    attemptTokens,
    runAlreadyCharged: charged.length > 0,
  });
  const recorded = await recordUsageEvent(c, {
    organizationId: input.organizationId,
    eventType: "ai_run",
    feature: input.feature,
    memberUserMongoId: attempts[0]?.requester ?? null,
    quantity: attemptTokens,
    credits,
    creditRuleId: rule?.id ?? null,
    sourceRef: sourceRefOf(input.attemptId),
    occurredAt: new Date(attempt.updated_at),
  });
  // Marked on the attempt itself, which moves with its run, so the run is never charged twice.
  await c.query("UPDATE rfpilot.ai_provider_attempts SET charged_credits=$2 WHERE id=$1", [input.attemptId, recorded ? credits : 0]);
  return recorded;
};

/** How long an unsettled attempt holds credits. Provider calls time out well inside this; an attempt
    still unsettled after it belongs to a worker that died, and stops holding anything. Orphaned
    attempts count too: a new attempt of a run marks its siblings orphaned while they may still be
    in flight, and they can still succeed. */
export const RESERVATION_WINDOW_MINUTES = 30;

/** Credits held right now by this organization's AI calls in flight. */
export const reservedCredits = async (c: PoolClient, organizationId: string): Promise<number> => {
  const rows = await c.query<{ held: string }>(
    `SELECT coalesce(sum(reserved_credits),0)::bigint AS held FROM rfpilot.ai_provider_attempts
      WHERE organization_id=$1 AND state IN ('pending_call','orphaned') AND created_at > now() - make_interval(mins => $2)`,
    [organizationId, RESERVATION_WINDOW_MINUTES],
  );
  return Number(rows.rows[0]?.held ?? 0);
};

/** Credits the plan's AI credit check counts as in use but not yet consumed (subscriptions phase 2c):
    calls in flight (or crashed) within the reservation window, and calls that succeeded and aren't
    charged yet (charging is a separate transaction, and the usage backfill catches up a failed one).
    A run-priced run is charged at most once, so its attempts hold its price once (the largest
    hold); a token-priced run's attempts each hold their own. */
export const creditsHeldForLimit = async (c: PoolClient, organizationId: string): Promise<number> => {
  const rows = await c.query<{ held: string }>(
    `SELECT coalesce(sum(CASE WHEN g.per_run THEN g.largest ELSE g.total END),0)::numeric AS held
       FROM (SELECT a.run_type, a.run_id, max(a.reserved_credits) AS largest, sum(a.reserved_credits) AS total,
                    EXISTS (SELECT 1 FROM rfpilot.credit_rules r WHERE r.feature = a.run_type AND r.unit = 'run') AS per_run
               FROM rfpilot.ai_provider_attempts a
              WHERE a.organization_id = $1 AND a.created_at > now() - make_interval(mins => $2)
                AND (a.state IN ('pending_call','orphaned') OR (a.state = 'succeeded' AND a.charged_credits IS NULL))
              GROUP BY a.run_type, a.run_id) g`,
    [organizationId, RESERVATION_WINDOW_MINUTES],
  );
  return Number(rows.rows[0]?.held ?? 0);
};

/** Runs work with the organization (by its Mongo id) set as the tenant. */
export const withOrganizationTenant = <T>(
  organizationMongoId: string,
  work: (c: PoolClient, organizationId: string) => Promise<T>,
): Promise<T> =>
  withPostgresTransaction(async (c) => {
    await c.query("SELECT set_config('app.organization_mongo_id',$1,true)", [organizationMongoId]);
    const org = await c.query<{ id: string }>("SELECT id FROM rfpilot.organizations WHERE external_mongo_id=$1", [organizationMongoId]);
    if (!org.rows[0]) throw new UsageMeteringError("ORGANIZATION_NOT_READY", "Organization data foundation is unavailable.", 503);
    await c.query("SELECT set_config('app.organization_id',$1,true)", [org.rows[0].id]);
    return work(c, org.rows[0].id);
  });

/** Records that a proposal was created. Proposals live in MongoDB, so this runs after the proposal
    is saved; the usage backfill records any proposal this missed. */
export const recordProposalCreated = (input: {
  organizationMongoId: string;
  proposalMongoId: string;
  memberUserMongoId: string | null;
  createdAt: Date;
}): Promise<boolean> =>
  withOrganizationTenant(input.organizationMongoId, (c, organizationId) =>
    recordUsageEvent(c, {
      organizationId,
      eventType: "proposal_created",
      memberUserMongoId: input.memberUserMongoId,
      quantity: 1,
      credits: 0,
      sourceRef: `proposal:${input.proposalMongoId}`,
      occurredAt: input.createdAt,
    }));

export type UsageBalance = { period: string; proposalsCreated: number; creditsConsumed: number; creditsAdjusted: number };

/** Balances for the periods that start in [from, to). */
export const loadBalances = async (c: PoolClient, organizationId: string, from: Date, to: Date): Promise<UsageBalance[]> => {
  const rows = await c.query<{ period: string; proposals_created: number; credits_consumed: string; credits_adjusted: string }>(
    `SELECT to_char(period_start,'YYYY-MM') AS period, proposals_created, credits_consumed, credits_adjusted
       FROM rfpilot.usage_balances WHERE organization_id=$1 AND period_start >= date_trunc('month', $2::timestamptz AT TIME ZONE 'UTC')::date
        AND period_start < $3::timestamptz AT TIME ZONE 'UTC' ORDER BY period_start`,
    [organizationId, from, to],
  );
  return rows.rows.map((row) => ({
    period: row.period,
    proposalsCreated: Number(row.proposals_created),
    creditsConsumed: Number(row.credits_consumed),
    creditsAdjusted: Number(row.credits_adjusted),
  }));
};
