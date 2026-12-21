import mongoose from "mongoose";
import type { PoolClient } from "pg";
import { withPostgresTransaction } from "../../../../config/postgres";
import { creditsHeldForLimit } from "../../usageMetering/usageLedger";
import { PlanLimitReachedError, isPlanExempt, planIdOf, planOf } from "../domain/plans";
import { allowancePeriodOf, modeOf, type LimitEvent } from "../domain/limits";
import { loadOrganizationPlanState } from "./mongoOrganizationEntitlements";
import { planCatalog } from "./postgresPlanCatalog";

/* The AI credit check (subscriptions phase 2c), in two parts.

   loadCreditPlan, BEFORE the provider-attempt transaction: the organization's plan (MongoDB) and
   the switch. Nothing slow runs while a lock is held.

   checkCredits, INSIDE the attempt transaction, after the run lock: an organization-wide lock, so
   two calls of one organization check one at a time and the credits the first holds count against
   the second; then only Postgres reads.
   allowed: the plan version's aiCredits, plus staff adjustments in the same period.
   used:    credits consumed in the period, plus credits held (creditsHeldForLimit).
   The period is the current month (UTC) for a monthly allowance, all time for a lifetime one.

   A call is over when what it would hold doesn't fit; a call that holds nothing (a rule with no
   reserve) is over only when nothing is left, so its overshoot is bounded only by the calls
   started before the balance ran out: set reserve_credits on token-priced rules before enforcing.
   report_only: the call goes on, and the event is handed back to record after the commit, so a
   failed record never fails the call. enforce: PlanLimitReachedError (the transaction rolls back,
   no attempt is recorded, the provider is never called). */

export type CreditPlan = {
  organizationMongoId: string;
  planKey: string;
  planVersion: number;
  aiCredits: number;
  monthly: boolean;
  period: string;
  enforced: boolean;
};

/** Thrown when the check can't read the plan while credits are enforced; the worker retries it. */
export class CreditCheckUnavailableError extends Error {
  readonly code = "PLAN_CHECK_UNAVAILABLE";
  readonly retryable = true;
  readonly status = 503;
  constructor() {
    super("The plan check is unavailable. Try again shortly.");
    this.name = "CreditCheckUnavailableError";
  }
}

const SKIP_LOG_EVERY_MS = 60_000;
let lastSkipLog = 0;
const logSkip = (why: string) => {
  const now = Date.now();
  if (now - lastSkipLog < SKIP_LOG_EVERY_MS) return;
  lastSkipLog = now;
  console.error(`AI credit check skipped (report only): ${why}`);
};

/** The plan to check an organization's AI call against, or null when there is nothing to check. */
export const loadCreditPlan = async (organizationId: string, at: Date = new Date()): Promise<CreditPlan | null> => {
  const catalog = await planCatalog();
  const enforced = modeOf(catalog.enforcement, "aiCredits") === "enforce";
  const mongoId = await withPostgresTransaction(async (c) => {
    await c.query("SELECT set_config('app.organization_id',$1,true)", [organizationId]);
    const org = await c.query<{ external_mongo_id: string | null }>("SELECT external_mongo_id FROM rfpilot.organizations WHERE id = $1", [organizationId]);
    return org.rows[0]?.external_mongo_id ?? null;
  });
  // An organization with no Mongo record (system jobs, fixtures) has no plan to check.
  if (!mongoId) return null;
  // The API and the durable worker connect to MongoDB before they start. Without a connection
  // (a reconnect, a script) the plan can't be read: enforced, the call waits for a retry;
  // report only, it goes on and the skip is logged.
  if (mongoose.connection.readyState !== 1) {
    if (enforced) throw new CreditCheckUnavailableError();
    logSkip("MongoDB is not connected in this process.");
    return null;
  }
  let organization;
  try {
    organization = await loadOrganizationPlanState(mongoId);
  } catch {
    if (enforced) throw new CreditCheckUnavailableError();
    logSkip("the organization's plan could not be read.");
    return null;
  }
  if (!organization || isPlanExempt(organization)) return null;
  const plan = planOf(organization, catalog);
  if (plan.limits.aiCredits === null) return null;
  return {
    organizationMongoId: mongoId,
    planKey: planIdOf(organization, catalog),
    planVersion: plan.version,
    aiCredits: plan.limits.aiCredits,
    monthly: plan.allowancePeriod === "monthly",
    period: allowancePeriodOf(plan, at),
    enforced,
  };
};

const lockOrganization = (c: PoolClient, organizationId: string) =>
  // One key per organization, in the one-key space; run locks use the two-key space (lockAiRun).
  c.query("SELECT pg_advisory_xact_lock(hashtextextended('rfpilot.credit-check:' || $1, 0))", [organizationId]);

/** Credits consumed and adjusted this month (UTC) for a monthly allowance, or all time. Also read
    by the Plan & billing page (phase 4a), so what it shows is what the check counts. */
export const balanceOf = async (c: PoolClient, organizationId: string, monthly: boolean) => {
  const rows = await c.query<{ consumed: string; adjusted: string }>(
    `SELECT coalesce(sum(credits_consumed),0)::numeric AS consumed, coalesce(sum(credits_adjusted),0)::numeric AS adjusted
       FROM rfpilot.usage_balances
      WHERE organization_id = $1 AND ($2::boolean IS FALSE OR period_start = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date)`,
    [organizationId, monthly],
  );
  return { consumed: Number(rows.rows[0]?.consumed ?? 0), adjusted: Number(rows.rows[0]?.adjusted ?? 0) };
};

/** Inside the attempt transaction. Answers the report_only event to record after the commit, or null. */
export const checkCredits = async (
  c: PoolClient,
  plan: CreditPlan,
  input: { organizationId: string; reserving: number; memberUserMongoId: string | null },
): Promise<LimitEvent | null> => {
  await lockOrganization(c, input.organizationId);
  const [balance, held] = await Promise.all([balanceOf(c, input.organizationId, plan.monthly), creditsHeldForLimit(c, input.organizationId)]);
  const allowed = Math.max(0, plan.aiCredits + balance.adjusted);
  const used = Math.max(0, balance.consumed) + Math.max(0, held);
  const reserving = Math.max(0, input.reserving);
  const over = reserving > 0 ? used + reserving > allowed : used >= allowed;
  if (!over) return null;
  const event: LimitEvent = {
    organizationMongoId: plan.organizationMongoId,
    gate: "aiCredits",
    enforced: plan.enforced,
    planKey: plan.planKey,
    planVersion: plan.planVersion,
    used,
    allowed,
    period: plan.period,
    memberUserMongoId: input.memberUserMongoId,
  };
  if (!plan.enforced) return event;
  const error = new PlanLimitReachedError(event.planKey, allowed, used, "aiCredits", event.period);
  error.event = event;
  throw error;
};
