/* Usage metering (subscriptions phase 1). Turns recorded AI runs into AI credits, which a
   customer's plan will allow, and into provider cost, which only RFPilot staff see. Pure: the
   repository loads runs, rules and prices; everything here is arithmetic on them. Nothing here
   enforces a limit. */

export const USAGE_FEATURES = [
  "proposal_context",
  "proposal_draft",
  "conversation_chat",
  "vendor_response_analyze",
  "platform_assistant",
  "vendor_requirement_facts",
] as const;
export type UsageFeature = (typeof USAGE_FEATURES)[number];

/** One AI run as the provider attempt ledger recorded it, summed over its attempts. */
export type MeteredRun = {
  feature: UsageFeature;
  runId: string;
  actorUserMongoId: string | null;
  /** When the run first succeeded; null when no attempt succeeded. */
  succeededAt: Date | null;
  /** When the run's first attempt began (used to price runs that never succeeded). */
  startedAt: Date;
  attempts: number;
  /** Attempts still pending or orphaned: the provider may have billed them, but no tokens are known. */
  unsettledAttempts: number;
  /** Tokens of succeeded attempts: these are what a customer is charged credits for. */
  succeededInputTokens: number;
  succeededOutputTokens: number;
  /** Tokens of every attempt, failed ones included, per model: what the provider bills RFPilot. */
  parts: Array<{ model: string; billedInputTokens: number; billedOutputTokens: number }>;
};

export type CreditRule = {
  /** The stored rule's id, recorded on each usage event it priced. */
  id?: string;
  organizationScoped: boolean;
  feature: UsageFeature;
  unit: "run" | "thousand_tokens";
  credits: number;
  /** Credits held before a call of a token-priced feature, whose tokens are not yet known. */
  reserveCredits?: number;
  effectiveFrom: Date;
};

export type ModelPrice = {
  model: string;
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  effectiveFrom: Date;
};

export type UsageTotals = {
  runs: number;
  credits: number;
  inputTokens: number;
  outputTokens: number;
  /** Provider cost in micro-dollars; null when a model used had no price on record. */
  costMicros: number | null;
};

export type UsageSummary = {
  from: string;
  to: string;
  total: UsageTotals;
  byFeature: Array<{ feature: UsageFeature } & UsageTotals>;
  byMember: Array<{ actorUserMongoId: string | null } & UsageTotals>;
  byMonth: Array<{ month: string } & UsageTotals>;
  /** Succeeded runs whose feature had no credit rule in effect; counted as zero credits. */
  unratedRuns: number;
  /** Models with usage but no price in effect, so cost totals are incomplete. */
  unpricedModels: string[];
  /** Attempts with no recorded outcome (pending or orphaned); their cost is not in the totals. */
  unsettledAttempts: number;
};

const latestInEffect = <T extends { effectiveFrom: Date }>(rows: T[], at: Date): T | null => {
  let best: T | null = null;
  for (const row of rows) {
    if (row.effectiveFrom.getTime() > at.getTime()) continue;
    if (!best || row.effectiveFrom.getTime() > best.effectiveFrom.getTime()) best = row;
  }
  return best;
};

/** The rule a run is charged under: the organization's own rule in effect at that time, else the
    platform rule. Rules are versioned by effective date, so past runs keep their old rate. */
export const ruleFor = (rules: CreditRule[], feature: UsageFeature, at: Date): CreditRule | null => {
  const forFeature = rules.filter((rule) => rule.feature === feature);
  return latestInEffect(forFeature.filter((rule) => rule.organizationScoped), at)
    ?? latestInEffect(forFeature.filter((rule) => !rule.organizationScoped), at);
};

/** Credits for one run, in whole credits rounded up so a partly used credit is never free. Only a
    run with a succeeded attempt is charged; a "run" rule charges once however many attempts the
    run took, a token rule charges for the succeeded attempts' tokens. */
export const creditsFor = (run: MeteredRun, rule: CreditRule | null): number => {
  if (!run.succeededAt || !rule) return 0;
  const exact = rule.unit === "run"
    ? rule.credits
    : ((run.succeededInputTokens + run.succeededOutputTokens) / 1000) * rule.credits;
  return Math.ceil(Math.round(exact * 1000) / 1000);
};

/** Provider cost of one run in micro-dollars, every attempt included; null when a model it used
    has no price in effect. */
export const costFor = (run: MeteredRun, prices: ModelPrice[]): number | null => {
  let total = 0;
  for (const part of run.parts) {
    if (part.billedInputTokens + part.billedOutputTokens === 0) continue;
    const price = latestInEffect(prices.filter((p) => p.model === part.model), run.startedAt);
    if (!price) return null;
    total += (part.billedInputTokens * price.inputMicrosPerMillion + part.billedOutputTokens * price.outputMicrosPerMillion) / 1_000_000;
  }
  return total;
};

const unpricedModelsOf = (run: MeteredRun, prices: ModelPrice[]): string[] =>
  run.parts
    .filter((part) => part.billedInputTokens + part.billedOutputTokens > 0)
    .filter((part) => !latestInEffect(prices.filter((p) => p.model === part.model), run.startedAt))
    .map((part) => part.model);

const empty = (): UsageTotals => ({ runs: 0, credits: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 });

const add = (into: UsageTotals, run: MeteredRun, credits: number, cost: number | null): void => {
  into.runs += 1;
  into.credits += credits;
  for (const part of run.parts) {
    into.inputTokens += part.billedInputTokens;
    into.outputTokens += part.billedOutputTokens;
  }
  into.costMicros = into.costMicros === null || cost === null ? null : into.costMicros + cost;
};

// Credits are already whole per run, so every breakdown sums to the total; cost is kept in whole
// micro-dollars.
const finish = (totals: UsageTotals): UsageTotals => ({
  ...totals,
  costMicros: totals.costMicros === null ? null : Math.round(totals.costMicros),
});

const monthOf = (date: Date): string => date.toISOString().slice(0, 7);

export const summarizeUsage = (input: {
  from: Date;
  to: Date;
  runs: MeteredRun[];
  rules: CreditRule[];
  prices: ModelPrice[];
}): UsageSummary => {
  const total = empty();
  const features = new Map<UsageFeature, UsageTotals>();
  const members = new Map<string | null, UsageTotals>();
  const months = new Map<string, UsageTotals>();
  const unpriced = new Set<string>();
  let unratedRuns = 0;
  let unsettledAttempts = 0;
  for (const run of input.runs) {
    unsettledAttempts += run.unsettledAttempts;
    const at = run.succeededAt ?? run.startedAt;
    const rule = ruleFor(input.rules, run.feature, at);
    if (run.succeededAt && !rule) unratedRuns += 1;
    const credits = creditsFor(run, rule);
    const cost = costFor(run, input.prices);
    for (const model of unpricedModelsOf(run, input.prices)) unpriced.add(model);
    add(total, run, credits, cost);
    for (const [map, key] of [[features, run.feature], [members, run.actorUserMongoId], [months, monthOf(at)]] as const) {
      const bucket = (map as Map<unknown, UsageTotals>).get(key) ?? empty();
      add(bucket, run, credits, cost);
      (map as Map<unknown, UsageTotals>).set(key, bucket);
    }
  }
  const byCreditsDesc = (a: UsageTotals, b: UsageTotals) => b.credits - a.credits || b.runs - a.runs;
  return {
    from: input.from.toISOString(),
    to: input.to.toISOString(),
    total: finish(total),
    byFeature: [...features].map(([feature, t]) => ({ feature, ...finish(t) })).sort(byCreditsDesc),
    byMember: [...members].map(([actorUserMongoId, t]) => ({ actorUserMongoId, ...finish(t) })).sort(byCreditsDesc),
    byMonth: [...months].map(([month, t]) => ({ month, ...finish(t) })).sort((a, b) => a.month.localeCompare(b.month)),
    unratedRuns,
    unpricedModels: [...unpriced].sort(),
    unsettledAttempts,
  };
};

/** The calendar month (UTC) a usage event counts in, as its first day. Billing periods that follow
    the Stripe subscription replace calendar months in phase 3. */
export const periodStartOf = (at: Date): string => `${at.toISOString().slice(0, 7)}-01`;

/** Credits to hold before one provider call: a per-run feature holds its price unless the run has
    already been charged, a token-priced feature holds the rule's estimate. */
export const creditsToHold = (rule: CreditRule | null, runAlreadyCharged: boolean): number => {
  if (!rule) return 0;
  if (rule.unit === "run") return runAlreadyCharged ? 0 : Math.ceil(rule.credits);
  return Math.max(0, Math.ceil(rule.reserveCredits ?? 0));
};

/** Credits one succeeded attempt adds to its run. Runs are charged in whole credits (creditsFor), so
    each attempt adds the difference between the run charged with and without it: the attempts of a
    run, recorded in any order, add up to exactly what the run costs. */
export const attemptCredits = (input: {
  rule: CreditRule | null;
  firstSucceededAt: Date;
  chargedTokens: number;
  attemptTokens: number;
  runAlreadyCharged: boolean;
}): number => {
  const charge = (tokens: number, succeeded: boolean) => creditsFor({
    succeededAt: succeeded ? input.firstSucceededAt : null,
    succeededInputTokens: tokens,
    succeededOutputTokens: 0,
  } as MeteredRun, input.rule);
  return Math.max(0, charge(input.chargedTokens + input.attemptTokens, true) - charge(input.chargedTokens, input.runAlreadyCharged));
};

export class UsageMeteringError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) {
    super(message);
  }
}

const MAX_RANGE_DAYS = 400;

/** A reporting window from query input: defaults to the current calendar month (UTC), at most
    about 13 months long so a single read stays bounded. */
export const usageWindow = (fromInput: unknown, toInput: unknown, now: Date = new Date()): { from: Date; to: Date } => {
  const parse = (value: unknown, name: string): Date | null => {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new UsageMeteringError("INVALID_USAGE_RANGE", `${name} must be a date in YYYY-MM-DD form.`, 400);
    }
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new UsageMeteringError("INVALID_USAGE_RANGE", `${name} is not a real date.`, 400);
    return date;
  };
  const from = parse(fromInput, "from") ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  // `to` is inclusive for the caller, so the window ends at the start of the next day.
  const toDay = parse(toInput, "to");
  const to = toDay ? new Date(toDay.getTime() + 86_400_000) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  if (to.getTime() <= from.getTime()) throw new UsageMeteringError("INVALID_USAGE_RANGE", "to must be on or after from.", 400);
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) {
    throw new UsageMeteringError("INVALID_USAGE_RANGE", `The range can be at most ${MAX_RANGE_DAYS} days.`, 400);
  }
  return { from, to };
};
