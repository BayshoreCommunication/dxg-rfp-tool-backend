/* What RFPilot staff may send when they edit the plan catalog and usage rates (subscriptions
   phase 2b). Pure: every value is checked and rebuilt here before anything is written, and the
   database functions in migration 069 check the shape again. */

import { USAGE_FEATURES, type UsageFeature } from "../../usageMetering/domain";
import { FEATURE_KEYS, LIMIT_KEYS, PLAN_KEY, type FeatureKey, type LimitKey } from "./planCatalog";

export class CatalogEditError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
    this.name = "CatalogEditError";
  }
}

const invalid = (message: string) => new CatalogEditError("INVALID_CATALOG_EDIT", message);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_LIMIT = 10_000_000;
const MAX_PRICE_CENTS = 100_000_000;

/** Every change says why: 3–500 characters, kept in the change record. */
export const parseReason = (value: unknown): string => {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length < 3 || reason.length > 500) throw invalid("Give a reason for this change (3–500 characters).");
  return reason;
};

const parseName = (value: unknown): string => {
  const name = typeof value === "string" ? value.trim() : "";
  if (name.length < 1 || name.length > 80) throw invalid("A plan name is 1–80 characters.");
  return name;
};

const parseVisibility = (value: unknown): "public" | "hidden" => {
  if (value !== "public" && value !== "hidden") throw invalid("Visibility is public or hidden.");
  return value;
};

const parseSortOrder = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10_000) throw invalid("Sort order is a whole number from 0 to 10,000.");
  return value;
};

export type NewPlan = { key: string; name: string; visibility: "public" | "hidden"; sortOrder: number; reason: string };
export const parseNewPlan = (input: Record<string, unknown>): NewPlan => {
  const key = typeof input.key === "string" ? input.key.trim() : "";
  if (!PLAN_KEY.test(key)) throw invalid("A plan key is 2–40 lower-case letters, digits or underscores, starting with a letter.");
  return { key, name: parseName(input.name), visibility: parseVisibility(input.visibility), sortOrder: parseSortOrder(input.sortOrder), reason: parseReason(input.reason) };
};

export type PlanUpdate = { name: string; visibility: "public" | "hidden"; sortOrder: number; retired: boolean; reason: string };
export const parsePlanUpdate = (input: Record<string, unknown>): PlanUpdate => {
  if (typeof input.retired !== "boolean") throw invalid("Say whether the plan is retired.");
  return { name: parseName(input.name), visibility: parseVisibility(input.visibility), sortOrder: parseSortOrder(input.sortOrder), retired: input.retired, reason: parseReason(input.reason) };
};

/** A complete set: every limit the registry names, each a whole number or null (unlimited). */
export const parseCompleteLimits = (value: unknown): Record<LimitKey, number | null> => {
  if (!isRecord(value)) throw invalid("Limits are required.");
  const unknown = Object.keys(value).filter((key) => !(LIMIT_KEYS as readonly string[]).includes(key));
  if (unknown.length) throw invalid(`Unknown limit: ${unknown.join(", ")}.`);
  return Object.fromEntries(LIMIT_KEYS.map((key) => {
    const raw = value[key];
    if (raw === null) return [key, null];
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_LIMIT) {
      throw invalid(`Set the ${key} limit: a whole number from 0 to ${MAX_LIMIT.toLocaleString("en-US")}, or unlimited.`);
    }
    return [key, raw];
  })) as Record<LimitKey, number | null>;
};

/** A complete set: every feature the registry names, each on or off. */
export const parseCompleteFeatures = (value: unknown): Record<FeatureKey, boolean> => {
  if (!isRecord(value)) throw invalid("Features are required.");
  const unknown = Object.keys(value).filter((key) => !(FEATURE_KEYS as readonly string[]).includes(key));
  if (unknown.length) throw invalid(`Unknown feature: ${unknown.join(", ")}.`);
  return Object.fromEntries(FEATURE_KEYS.map((key) => {
    if (typeof value[key] !== "boolean") throw invalid(`Turn the ${key} feature on or off.`);
    return [key, value[key]];
  })) as Record<FeatureKey, boolean>;
};

const parsePrice = (value: unknown, label: string): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_PRICE_CENTS) throw invalid(`The ${label} price is a whole number of cents, or empty.`);
  return value;
};

const parseNote = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw invalid("A note is text.");
  const note = value.trim();
  if (note.length > 500) throw invalid("A note is at most 500 characters.");
  return note || null;
};

export type DraftInput = {
  allowancePeriod: "lifetime" | "monthly";
  limits: Record<LimitKey, number | null>;
  features: Record<FeatureKey, boolean>;
  priceMonthlyCents: number | null;
  priceYearlyCents: number | null;
  currency: string;
  note: string | null;
  reason: string;
};
export const parseDraft = (input: Record<string, unknown>): DraftInput => {
  if (input.allowancePeriod !== "lifetime" && input.allowancePeriod !== "monthly") throw invalid("The allowance period is lifetime or monthly.");
  const currency = input.currency === undefined ? "usd" : input.currency;
  if (typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) throw invalid("The currency is a three-letter lower-case code, such as usd.");
  return {
    allowancePeriod: input.allowancePeriod,
    limits: parseCompleteLimits(input.limits),
    features: parseCompleteFeatures(input.features),
    priceMonthlyCents: parsePrice(input.priceMonthlyCents, "monthly"),
    priceYearlyCents: parsePrice(input.priceYearlyCents, "yearly"),
    currency,
    note: parseNote(input.note),
    reason: parseReason(input.reason),
  };
};

export const PUBLISH_MODES = ["at_renewal", "now"] as const;
export type PublishMode = (typeof PUBLISH_MODES)[number];
export type PublishInput = { version: number; mode: PublishMode; reason: string };
export const parsePublish = (input: Record<string, unknown>): PublishInput => {
  if (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 1) throw invalid("Name the draft version being published.");
  if (!(PUBLISH_MODES as readonly unknown[]).includes(input.mode)) throw invalid("Choose when organizations on this plan move: at_renewal or now.");
  return { version: input.version, mode: input.mode as PublishMode, reason: parseReason(input.reason) };
};

const parseEffectiveFrom = (value: unknown, now: Date): Date => {
  if (value === undefined || value === null || value === "") return now;
  const at = typeof value === "string" ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) throw invalid("The effective date is an ISO date and time.");
  if (at.getTime() < now.getTime() - 60_000) throw invalid("A rate can only take effect from now or later.");
  if (at.getTime() > now.getTime() + 366 * 86_400_000) throw invalid("A rate can take effect at most a year ahead.");
  return at;
};

export type CreditRuleInput = {
  feature: UsageFeature;
  unit: "run" | "thousand_tokens";
  credits: number;
  effectiveFrom: Date;
  reserveCredits: number;
  note: string | null;
  reason: string;
};
export const parseCreditRule = (input: Record<string, unknown>, now: Date): CreditRuleInput => {
  if (!(USAGE_FEATURES as readonly unknown[]).includes(input.feature)) throw invalid(`The feature is one of: ${USAGE_FEATURES.join(", ")}.`);
  if (input.unit !== "run" && input.unit !== "thousand_tokens") throw invalid("The unit is run or thousand_tokens.");
  const credits = input.credits;
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0 || credits > 1_000_000 || Math.round(credits * 1000) !== credits * 1000) {
    throw invalid("Credits are a number from 0 to 1,000,000 with at most three decimals.");
  }
  const reserve = input.reserveCredits ?? 0;
  if (typeof reserve !== "number" || !Number.isInteger(reserve) || reserve < 0 || reserve > 1_000_000) throw invalid("Credits to hold are a whole number from 0 to 1,000,000.");
  return {
    feature: input.feature as UsageFeature,
    unit: input.unit,
    credits,
    effectiveFrom: parseEffectiveFrom(input.effectiveFrom, now),
    reserveCredits: reserve,
    note: parseNote(input.note),
    reason: parseReason(input.reason),
  };
};

export type ModelPriceInput = {
  provider: "openai";
  model: string;
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  effectiveFrom: Date;
  reason: string;
};
export const parseModelPrice = (input: Record<string, unknown>, now: Date): ModelPriceInput => {
  if (input.provider !== "openai") throw invalid("The provider is openai.");
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (!/^[A-Za-z0-9._:/-]{1,200}$/.test(model)) throw invalid("The model is the provider's model name.");
  const micros = (value: unknown, label: string) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000_000_000) throw invalid(`The ${label} price is a whole number of micro-dollars per million tokens.`);
    return value;
  };
  return {
    provider: "openai",
    model,
    inputMicrosPerMillion: micros(input.inputMicrosPerMillion, "input"),
    outputMicrosPerMillion: micros(input.outputMicrosPerMillion, "output"),
    effectiveFrom: parseEffectiveFrom(input.effectiveFrom, now),
    reason: parseReason(input.reason),
  };
};

/** What publishing a version changes, against the plan's current latest version. */
export type VersionDiff = {
  limits: { key: LimitKey; from: number | null; to: number | null; lowered: boolean }[];
  featuresRemoved: FeatureKey[];
  featuresAdded: FeatureKey[];
};
const lowered = (from: number | null, to: number | null) => to !== null && (from === null || to < from);
export const diffVersions = (
  current: { limits: Record<LimitKey, number | null>; features: Record<FeatureKey, boolean> } | null,
  next: { limits: Record<LimitKey, number | null>; features: Record<FeatureKey, boolean> },
): VersionDiff => ({
  limits: LIMIT_KEYS.filter((key) => !current || current.limits[key] !== next.limits[key]).map((key) => {
    const from = current ? current.limits[key] : null;
    return { key, from, to: next.limits[key], lowered: current ? lowered(from, next.limits[key]) : false };
  }),
  featuresRemoved: current ? FEATURE_KEYS.filter((key) => current.features[key] && !next.features[key]) : [],
  featuresAdded: FEATURE_KEYS.filter((key) => next.features[key] && !current?.features[key]),
});
