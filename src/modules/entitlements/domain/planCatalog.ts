import type { Enforcement } from "./limits";

/* The plan catalog (subscriptions phase 2a). Plans, their limits and their features are data that
   RFPilot staff manage (rfpilot.plans and rfpilot.plan_versions). This file defines only WHICH limits
   and features exist, because each one needs a check somewhere in the code; every number and switch
   comes from the catalog. Pure: no I/O. */

/** What a plan can limit. A value is a whole number, or null for unlimited. */
export const LIMIT_KEYS = ["proposals", "aiCredits", "seats", "teams"] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

/** What a plan can switch on. */
export const FEATURE_KEYS = [
  "vendorResponses",
  "proposalIntelligence",
  "sendToVendors",
  "assistant",
  "investmentGuidance",
  "microsoftSso",
  "support",
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

/** Limits and features the server checks. Since phase 2c every one has a check; those added in 2c
    run in the mode staff set (domain/limits.ts), the earlier ones are always enforced. */
export const ENFORCED_LIMITS: readonly LimitKey[] = LIMIT_KEYS;
export const ENFORCED_FEATURES: readonly FeatureKey[] = FEATURE_KEYS;

/** The plan an organization falls back to: unknown or missing plans get exactly this. */
export const FALLBACK_PLAN = "free_trial";
export const PLAN_KEY = /^[a-z][a-z0-9_]{1,39}$/;

export type AllowancePeriod = "lifetime" | "monthly";

/** One published plan version, as every check reads it. */
export type CatalogPlan = {
  key: string;
  name: string;
  version: number;
  visibility: "public" | "hidden";
  sortOrder: number;
  /** A retired plan can't be given to another organization; organizations already on it keep it. */
  retired: boolean;
  allowancePeriod: AllowancePeriod;
  limits: Record<LimitKey, number | null>;
  features: Record<FeatureKey, boolean>;
};

export type PlanCatalog = {
  /** The switch of each check added in phase 2c; absent means every one is report_only. */
  enforcement?: Enforcement;
  /** Each plan's latest published version: what a new organization on the plan gets. */
  plans: ReadonlyMap<string, CatalogPlan>;
  /** Every published version of each plan, for organizations held on an earlier one. */
  versions?: ReadonlyMap<string, ReadonlyMap<number, CatalogPlan>>;
  /** Where it came from: the database, or the built-in plans when the database was never read. */
  source: "database" | "built_in";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads stored limits: a missing key is 0 (nothing allowed); an unknown key is an error. */
export const parseLimits = (value: unknown): Record<LimitKey, number | null> => {
  if (!isRecord(value)) throw new Error("limits must be an object");
  const unknown = Object.keys(value).filter((key) => !(LIMIT_KEYS as readonly string[]).includes(key));
  if (unknown.length) throw new Error(`unknown limit: ${unknown.join(", ")}`);
  return Object.fromEntries(LIMIT_KEYS.map((key) => {
    const raw = value[key];
    if (raw === null) return [key, null];
    if (raw === undefined) return [key, 0];
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) throw new Error(`limit ${key} must be a whole number ≥ 0 or null`);
    return [key, raw];
  })) as Record<LimitKey, number | null>;
};

/** Reads stored features: a missing key is off; an unknown key is an error. */
export const parseFeatures = (value: unknown): Record<FeatureKey, boolean> => {
  if (!isRecord(value)) throw new Error("features must be an object");
  const unknown = Object.keys(value).filter((key) => !(FEATURE_KEYS as readonly string[]).includes(key));
  if (unknown.length) throw new Error(`unknown feature: ${unknown.join(", ")}`);
  return Object.fromEntries(FEATURE_KEYS.map((key) => {
    const raw = value[key];
    if (raw !== undefined && typeof raw !== "boolean") throw new Error(`feature ${key} must be true or false`);
    return [key, raw === true];
  })) as Record<FeatureKey, boolean>;
};

const FREE_TRIAL_PROPOSAL_LIMIT = 2;

/** Config: PLAN_FREE_TRIAL_PROPOSAL_LIMIT (a whole number ≥ 0) caps the free-trial limit. It sets the
    built-in limit, and caps the catalog's: the smaller of the two applies, so a deployment that
    closed or narrowed the trial stays closed once the catalog loads. Empty: no cap. */
export const freeTrialLimit = (env: NodeJS.ProcessEnv): number => {
  const raw = env.PLAN_FREE_TRIAL_PROPOSAL_LIMIT?.trim();
  if (!raw) return FREE_TRIAL_PROPOSAL_LIMIT;
  if (!/^\d{1,6}$/.test(raw)) throw new Error("PLAN_FREE_TRIAL_PROPOSAL_LIMIT must be a whole number of RFPs");
  return Number(raw);
};

const allFeatures = (on: boolean) => Object.fromEntries(FEATURE_KEYS.map((key) => [key, on])) as Record<FeatureKey, boolean>;

/** The two plans as code defined them before the catalog, and as migration 068 seeds them. Used
    until the catalog is first read, so an API that can't reach the database behaves as before. */
export const builtInCatalog = (env: NodeJS.ProcessEnv = process.env): PlanCatalog => ({
  source: "built_in",
  plans: new Map<string, CatalogPlan>([
    ["free_trial", {
      key: "free_trial", name: "Free trial", version: 1, visibility: "public", sortOrder: 0, retired: false, allowancePeriod: "lifetime",
      limits: { proposals: freeTrialLimit(env), aiCredits: 1000, seats: 2, teams: 1 },
      features: { ...allFeatures(false), assistant: true },
    }],
    ["full_access", {
      key: "full_access", name: "Full access", version: 1, visibility: "hidden", sortOrder: 90, retired: false, allowancePeriod: "lifetime",
      limits: { proposals: null, aiCredits: null, seats: null, teams: null },
      features: allFeatures(true),
    }],
  ]),
});

/** A catalog is usable only if it has the fallback plan with a proposal limit the gate can apply. */
export const assertUsableCatalog = (catalog: PlanCatalog): PlanCatalog => {
  const fallback = catalog.plans.get(FALLBACK_PLAN);
  if (!fallback) throw new Error(`the plan catalog has no ${FALLBACK_PLAN} plan`);
  if (fallback.allowancePeriod !== "lifetime") throw new Error(`${FALLBACK_PLAN} must have a lifetime allowance`);
  return catalog;
};

/** Applies the PLAN_FREE_TRIAL_PROPOSAL_LIMIT cap to a catalog read from the database. */
export const capFreeTrial = (catalog: PlanCatalog, env: NodeJS.ProcessEnv): PlanCatalog => {
  if (!env.PLAN_FREE_TRIAL_PROPOSAL_LIMIT?.trim()) return catalog;
  const cap = freeTrialLimit(env);
  const capped = (plan: CatalogPlan): CatalogPlan =>
    plan.limits.proposals !== null && plan.limits.proposals <= cap ? plan : { ...plan, limits: { ...plan.limits, proposals: cap } };
  const trial = catalog.plans.get(FALLBACK_PLAN);
  if (!trial) return catalog;
  const plans = new Map(catalog.plans);
  plans.set(FALLBACK_PLAN, capped(trial));
  const trialVersions = catalog.versions?.get(FALLBACK_PLAN);
  if (!catalog.versions || !trialVersions) return { ...catalog, plans };
  const versions = new Map(catalog.versions);
  versions.set(FALLBACK_PLAN, new Map([...trialVersions].map(([version, plan]) => [version, capped(plan)])));
  return { ...catalog, plans, versions };
};
