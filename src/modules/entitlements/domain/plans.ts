/* Plan entitlements (ORG-601; plans as data since subscriptions phase 2a). What each plan allows
   is in the plan catalog (rfpilot.plans and plan_versions, read through planCatalog.ts); this file
   decides, for one organization, what its plan allows. The server enforces it on every create path
   and every gated route, so a client can't unlock anything by skipping a screen. */

import {
  FALLBACK_PLAN,
  builtInCatalog,
  type CatalogPlan,
  type FeatureKey,
  type LimitKey,
  type PlanCatalog,
} from "./planCatalog";
import { ALWAYS_ENFORCED_FEATURES, modeOf, periodKey, type LimitEvent } from "./limits";

/** The features the entitlements response reports (unchanged since ORG-601; the features added
    to the checks in phase 2c are reported by their routes' refusals). */
export const PLAN_FEATURES = ALWAYS_ENFORCED_FEATURES;
export type PlanFeature = FeatureKey;

/** A plan key from the catalog. */
export type PlanId = string;

let installed: PlanCatalog | null = null;

/** Called by the catalog loader each time it reads the catalog. */
export const installPlanCatalog = (catalog: PlanCatalog | null): void => {
  installed = catalog;
};

/** What the checks below read: a catalog passed in, else the loaded catalog, else the built-in plans
    (with the environment's free-trial override). An environment object is accepted for that override. */
export type CatalogSource = PlanCatalog | NodeJS.ProcessEnv;
const isCatalog = (source: CatalogSource | undefined): source is PlanCatalog =>
  typeof source === "object" && source !== null && (source as PlanCatalog).plans instanceof Map;
export const resolveCatalog = (source?: CatalogSource): PlanCatalog =>
  isCatalog(source) ? source : installed ?? builtInCatalog(source ?? process.env);

/** What the entitlement decisions read from an organization. Missing fields mean an older row. */
export type OrganizationPlanState = {
  kind?: string | null;
  plan?: string | null;
  /** The plan version the organization is held on; absent means the plan's latest version. */
  planVersion?: number | null;
  /** Lifetime count: never decremented, kept for reporting and lifetime allowances. */
  proposalsCreated?: number | null;
  /** The count for a monthly allowance: the month (UTC, "YYYY-MM") it counts, and the count. */
  proposalPeriod?: { key?: string | null; count?: number | null } | null;
};

/** An absent or unknown plan is the free trial: an unrecognized value never unlocks anything. */
export const planIdOf = (organization: OrganizationPlanState, source?: CatalogSource): PlanId => {
  const catalog = resolveCatalog(source);
  return typeof organization.plan === "string" && catalog.plans.has(organization.plan) ? organization.plan : FALLBACK_PLAN;
};

/** The catalog entry of the organization's plan (the free trial when its plan is unknown), at the
    version it is held on; a version the catalog doesn't have reads as the plan's latest. */
export const planOf = (organization: OrganizationPlanState, source?: CatalogSource): CatalogPlan => {
  const catalog = resolveCatalog(source);
  const key = planIdOf(organization, catalog);
  const latest = catalog.plans.get(key) as CatalogPlan;
  if (organization.plan !== key || typeof organization.planVersion !== "number") return latest;
  return catalog.versions?.get(key)?.get(organization.planVersion) ?? latest;
};

/** Legacy holding tenants (ORG-107/110) keep the access they had before plans existed. */
export const isPlanExempt = (organization: OrganizationPlanState): boolean => organization.kind === "legacy_holding";

const createdCount = (organization: OrganizationPlanState): number =>
  typeof organization.proposalsCreated === "number" && organization.proposalsCreated > 0
    ? Math.floor(organization.proposalsCreated)
    : 0;

export const proposalLimitOf = (organization: OrganizationPlanState, source?: CatalogSource): number | null =>
  isPlanExempt(organization) ? null : planOf(organization, source).limits.proposals;

/** Proposals counted against the plan's allowance: this month's for a monthly allowance (none yet
    when the stored count is for an earlier month), else every proposal ever created. */
export const proposalsUsedOf = (organization: OrganizationPlanState, source?: CatalogSource, at: Date = new Date()): number => {
  if (planOf(organization, source).allowancePeriod !== "monthly") return createdCount(organization);
  const period = organization.proposalPeriod;
  const count = period?.key === periodKey(at) && typeof period.count === "number" && period.count > 0 ? Math.floor(period.count) : 0;
  return count;
};

/** Whether the next proposal is refused: a lifetime allowance always (enforced since ORG-601); a
    monthly one only while staff have the proposals check on enforce. */
export const canCreateProposal = (organization: OrganizationPlanState, source?: CatalogSource, at: Date = new Date()): boolean => {
  const catalog = resolveCatalog(source);
  const limit = proposalLimitOf(organization, catalog);
  if (limit === null) return true;
  const plan = planOf(organization, catalog);
  if (plan.allowancePeriod === "monthly" && modeOf(catalog.enforcement, "proposals") !== "enforce") return true;
  return proposalsUsedOf(organization, catalog, at) < limit;
};

export const hasFeature = (
  organization: OrganizationPlanState,
  feature: PlanFeature,
  source?: CatalogSource,
): boolean => isPlanExempt(organization) || planOf(organization, source).features[feature] === true;

export type EntitlementSummary = {
  plan: PlanId;
  exempt: boolean;
  proposals: { created: number; limit: number | null; remaining: number | null; canCreate: boolean };
  /** The features the server checks today (PLAN_FEATURES). */
  features: Partial<Record<PlanFeature, boolean>>;
};

export const entitlementsOf = (organization: OrganizationPlanState, source?: CatalogSource): EntitlementSummary => {
  const catalog = resolveCatalog(source);
  const limit = proposalLimitOf(organization, catalog);
  const created = proposalsUsedOf(organization, catalog);
  return {
    plan: planIdOf(organization, catalog),
    exempt: isPlanExempt(organization),
    proposals: {
      created,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - created),
      canCreate: canCreateProposal(organization, catalog),
    },
    features: Object.fromEntries(PLAN_FEATURES.map((feature) => [feature, hasFeature(organization, feature, catalog)])) as Record<PlanFeature, boolean>,
  };
};

const FEATURE_LOCKED_MESSAGES: Record<PlanFeature, string> = {
  vendorResponses: "Vendor responses aren't included in your plan. Contact us to upgrade.",
  proposalIntelligence: "Proposal intelligence isn't included in your plan. Contact us to upgrade.",
  sendToVendors: "Sending to vendors isn't included in your plan. Contact us to upgrade.",
  assistant: "The assistant isn't included in your plan. Contact us to upgrade.",
  investmentGuidance: "Investment guidance isn't included in your plan. Contact us to upgrade.",
  microsoftSso: "Microsoft sign-in isn't included in your plan. Contact us to upgrade.",
  support: "Support isn't included in your plan. Contact us to upgrade.",
};

export const PLAN_LIMIT_REACHED = "PLAN_LIMIT_REACHED";
export const PLAN_FEATURE_LOCKED = "PLAN_FEATURE_LOCKED";
export const PLAN_ERROR_STATUS = 403;

const NOUNS: Record<LimitKey, [string, string]> = {
  proposals: ["proposal", "proposals"],
  aiCredits: ["AI credit", "AI credits"],
  seats: ["seat", "seats"],
  teams: ["team", "teams"],
};
const limitMessage = (key: LimitKey, limit: number, used: number, period: string | null): string => {
  const [one, many] = NOUNS[key];
  const noun = `${limit} ${limit === 1 ? one : many}`;
  const when = period && period !== "lifetime" ? " this month" : "";
  switch (key) {
    case "proposals":
      return `Your plan includes ${noun}${when} and your organization has created ${used}. Contact us to upgrade.`;
    case "aiCredits":
      return `Your organization has used the ${noun} its plan includes${when}. Contact us to upgrade or buy more credits.`;
    case "seats":
      return `Your plan includes ${noun} and all of them are in use. Contact us to upgrade.`;
    case "teams":
      return `Your plan includes ${noun} and your organization has ${used}. Contact us to upgrade.`;
  }
};

/* One refusal for every limit. `limit` and `created` keep their ORG-601 meaning for proposals (the
   allowance and the count) and carry the same numbers for the other limits; `limitKey` says which
   limit, and `period` which period it counts ("YYYY-MM", or "lifetime"). */
export class PlanLimitReachedError extends Error {
  /** What the refusing check records (rfpilot.plan_limit_events), once its transaction is over. */
  event?: LimitEvent;
  readonly status = PLAN_ERROR_STATUS;
  readonly code = PLAN_LIMIT_REACHED;
  constructor(
    readonly plan: PlanId,
    readonly limit: number,
    readonly created: number,
    readonly limitKey: LimitKey = "proposals",
    readonly period: string | null = null,
  ) {
    super(limitMessage(limitKey, limit, created, period));
    this.name = "PlanLimitReachedError";
  }
}

export class PlanFeatureLockedError extends Error {
  readonly status = PLAN_ERROR_STATUS;
  readonly code = PLAN_FEATURE_LOCKED;
  constructor(readonly plan: PlanId, readonly feature: PlanFeature) {
    super(FEATURE_LOCKED_MESSAGES[feature]);
    this.name = "PlanFeatureLockedError";
  }
}
