/* Plan limits, enforced (subscriptions phase 2c). Which checks have a switch, what a switch can say,
   and the decision a check makes. Pure: no I/O.

   A switchable check runs in one of two modes, set by RFPilot staff in admin (rfpilot.plan_enforcement):
   - report_only: the check runs; a refusal it would have made is recorded and the request goes on.
   - enforce: the request is refused with PLAN_LIMIT_REACHED or PLAN_FEATURE_LOCKED.
   Every switch starts report_only, and so does a catalog never read from the database: a new check
   never refuses anything until staff turn it on. The checks enforced before 2c have no switch and
   stay enforced: the lifetime proposal limit and the vendorResponses and proposalIntelligence features. */

import type { CatalogPlan, FeatureKey, LimitKey } from "./planCatalog";

export const ENFORCEMENT_GATES = [
  "proposals",
  "aiCredits",
  "seats",
  "teams",
  "sendToVendors",
  "assistant",
  "investmentGuidance",
  "microsoftSso",
  "support",
] as const;
export type EnforcementGate = (typeof ENFORCEMENT_GATES)[number];
export type EnforcementMode = "report_only" | "enforce";
export type Enforcement = ReadonlyMap<EnforcementGate, EnforcementMode>;

/** Features that were enforced before 2c: no switch, always refused when the plan lacks them. */
export const ALWAYS_ENFORCED_FEATURES: readonly FeatureKey[] = ["vendorResponses", "proposalIntelligence"];

export const isEnforcementGate = (value: unknown): value is EnforcementGate =>
  typeof value === "string" && (ENFORCEMENT_GATES as readonly string[]).includes(value);

/** Every switch report_only: what applies until the switches are read. */
export const REPORT_ONLY: Enforcement = new Map(ENFORCEMENT_GATES.map((gate) => [gate, "report_only" as const]));

export const modeOf = (enforcement: Enforcement | undefined, gate: EnforcementGate): EnforcementMode =>
  enforcement?.get(gate) === "enforce" ? "enforce" : "report_only";

/** A feature's check mode: always for the pre-2c features, else its switch. */
export const featureModeOf = (enforcement: Enforcement | undefined, feature: FeatureKey): "always" | EnforcementMode =>
  ALWAYS_ENFORCED_FEATURES.includes(feature) ? "always" : modeOf(enforcement, feature as EnforcementGate);

/** The calendar month (UTC) a monthly allowance counts in, as "YYYY-MM". Billing periods replace
    this when Stripe subscriptions arrive (phase 3). */
export const periodKey = (at: Date): string => at.toISOString().slice(0, 7);

/** The period a plan version's allowance counts over: the current month, or all time. */
export const allowancePeriodOf = (plan: Pick<CatalogPlan, "allowancePeriod">, at: Date): string =>
  plan.allowancePeriod === "monthly" ? periodKey(at) : "lifetime";

export type LimitVerdict = { over: boolean; allowed: number | null; used: number };

/** Whether adding `adding` to `used` goes over the plan's limit. Unlimited (null) is never over. A
    limit of 0 refuses everything. Usage already over a lowered limit is kept (never taken away);
    only adding more is refused. */
export const limitVerdict = (plan: Pick<CatalogPlan, "limits">, key: LimitKey, used: number, adding: number): LimitVerdict => {
  const allowed = plan.limits[key];
  const safeUsed = Number.isFinite(used) && used > 0 ? used : 0;
  if (allowed === null) return { over: false, allowed, used: safeUsed };
  return { over: safeUsed + adding > allowed, allowed, used: safeUsed };
};

/** What a check records when it refuses, or would have refused in report_only. */
export type LimitEvent = {
  organizationMongoId: string;
  gate: EnforcementGate;
  enforced: boolean;
  planKey: string;
  planVersion: number | null;
  used: number | null;
  allowed: number | null;
  period: string | null;
  memberUserMongoId: string | null;
};
