/* Plan entitlements (ORG-601; plans as data since subscriptions phase 2a). What each plan allows
   is in the plan catalog (rfpilot.plans and plan_versions, read through planCatalog.ts); this file
   decides, for one organization, what its plan allows. The server enforces it on every create path
   and every gated route, so a client can't unlock anything by skipping a screen. */

import {
  ENFORCED_FEATURES,
  FALLBACK_PLAN,
  builtInCatalog,
  type CatalogPlan,
  type FeatureKey,
  type PlanCatalog,
} from "./planCatalog";

/** Features the server checks today, as the entitlements response reports them. */
export const PLAN_FEATURES = ENFORCED_FEATURES;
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
  proposalsCreated?: number | null;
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

export const canCreateProposal = (organization: OrganizationPlanState, source?: CatalogSource): boolean => {
  const limit = proposalLimitOf(organization, source);
  return limit === null || createdCount(organization) < limit;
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
  const created = createdCount(organization);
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

export class PlanLimitReachedError extends Error {
  readonly status = PLAN_ERROR_STATUS;
  readonly code = PLAN_LIMIT_REACHED;
  constructor(readonly plan: PlanId, readonly limit: number, readonly created: number) {
    super(`Your plan includes ${limit} ${limit === 1 ? "proposal" : "proposals"} and your organization has created ${created}. Contact us to upgrade.`);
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
