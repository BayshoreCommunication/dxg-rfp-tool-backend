import { isPlanStaff, type PlanStaff } from "../../entitlements/application/manageOrganizationPlans";
import type { ModelPrice } from "../../usageMetering/domain";
import { BillingError } from "../domain/billing";
import type { OverviewOrganization } from "./billingOverview";
import type { BillingAuditWriter } from "./organizationBilling";

/* Subscriptions phase 5f: what AI costs RFPilot across every organization, for staff. AI provider
   attempts (every attempt, retries and failures included: the provider bills them) added up by UTC
   day, model and feature, with tokens and provider cost. Each organization is read under its own
   tenant (RLS), with the model prices that apply to it, and costed before it is added in: no
   organization's figures are returned, only the platform's sums. Read-only; one event in the staff
   organization per read. Cost is the price in effect at the start of each UTC day. */

export const PLATFORM_AI_COST_AUDIT = { read: "platform.ai_cost.read" } as const;
export const AI_COST_DAYS = [7, 30, 90] as const;
export type AiCostDays = (typeof AI_COST_DAYS)[number];
export const MAX_COST_ORGANIZATIONS = 1_000;
const CONCURRENCY = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One group of one organization's attempts. */
export type AttemptGroup = {
  day: string;
  model: string;
  feature: string;
  attempts: number;
  succeeded: number;
  inputTokens: number;
  outputTokens: number;
};

export interface AttemptCostSource {
  /** One organization's attempt groups in [from, to), and the model prices that apply to it. No
      Postgres record yet: none. */
  of(organizationId: string, window: { from: Date; to: Date }): Promise<{ groups: AttemptGroup[]; prices: ModelPrice[] }>;
}

export type CostTotals = {
  attempts: number;
  succeeded: number;
  inputTokens: number;
  outputTokens: number;
  /** Provider cost in micro-dollars of the attempts that had a price; `unpricedTokens` had none. */
  costMicros: number;
  unpricedTokens: number;
};

export type PlatformAiCost = {
  asOf: string;
  days: AiCostDays;
  from: string;
  to: string;
  organizations: { checked: number; truncated: boolean; failed: number };
  total: CostTotals;
  byDay: Array<{ day: string } & CostTotals>;
  byModel: Array<{ model: string } & CostTotals>;
  byFeature: Array<{ feature: string } & CostTotals>;
  /** Models used in the window with no price in effect: their tokens are counted, not costed. */
  unpricedModels: string[];
};

const empty = (): CostTotals => ({ attempts: 0, succeeded: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, unpricedTokens: 0 });

/** The price of `model` in effect at `at`: the latest that started by then. */
export const priceAt = (prices: ModelPrice[], model: string, at: Date): ModelPrice | null => {
  let best: ModelPrice | null = null;
  for (const price of prices) {
    if (price.model !== model || price.effectiveFrom.getTime() > at.getTime()) continue;
    if (!best || price.effectiveFrom.getTime() > best.effectiveFrom.getTime()) best = price;
  }
  return best;
};

const daysOf = (value: unknown): AiCostDays => {
  if (value === undefined || value === null || value === "") return 30;
  const days = Number(value);
  if (!(AI_COST_DAYS as readonly number[]).includes(days)) {
    throw new BillingError("INVALID_AI_COST_DAYS", "Choose 7, 30 or 90 days.", 400);
  }
  return days as AiCostDays;
};

/** Runs `work` over `items`, `limit` at a time. */
const pooled = async <T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await work(items[index]);
    }
  }));
};

export const createPlatformAiCost = (dependencies: {
  /** Every active organization, in id order after `afterId` (the 5a overview source). */
  organizations(afterId: string | null, limit: number): Promise<OverviewOrganization[]>;
  attempts: AttemptCostSource;
  audit: BillingAuditWriter;
  now?: () => Date;
  log?: (event: string, details: Record<string, unknown>) => void;
}) => async (staff: PlanStaff, query: { days?: unknown } = {}): Promise<PlatformAiCost> => {
  if (!isPlanStaff(staff)) throw new BillingError("FORBIDDEN", "Only RFPilot staff can do this.", 403);
  const days = daysOf(query.days);
  // Recorded before anything is read; if the event can't be written the read fails.
  await dependencies.audit.append({
    organizationId: staff.organizationId,
    actorUserId: staff.adminId,
    action: PLATFORM_AI_COST_AUDIT.read,
    targetType: "platform",
    targetId: "ai_cost",
    decision: "allowed",
    reason: "platform_ai_cost",
    correlationId: staff.correlationId,
    metadata: { agentAccountType: "admin", days },
  });

  const now = dependencies.now?.() ?? new Date();
  // Whole UTC days: today so far and the days before it.
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const from = new Date(today.getTime() - (days - 1) * DAY_MS);
  const to = now;

  // Every active organization, the platform's own and legacy holdings included: all of them cost RFPilot.
  const organizations: OverviewOrganization[] = [];
  let truncated = false;
  let afterId: string | null = null;
  for (let page = 0; page < 10_000; page += 1) {
    const batch = await dependencies.organizations(afterId, 500);
    for (const organization of batch) {
      if (organizations.length === MAX_COST_ORGANIZATIONS) { truncated = true; break; }
      organizations.push(organization);
    }
    if (batch.length < 500 || truncated) break;
    afterId = batch[batch.length - 1].id;
  }

  const total = empty();
  const byDay = new Map<string, CostTotals>();
  const byModel = new Map<string, CostTotals>();
  const byFeature = new Map<string, CostTotals>();
  const unpriced = new Set<string>();
  let failed = 0;
  await pooled(organizations, CONCURRENCY, async (organization) => {
    let read: Awaited<ReturnType<AttemptCostSource["of"]>>;
    try {
      read = await dependencies.attempts.of(organization.id, { from, to });
    } catch (error) {
      failed += 1;
      dependencies.log?.("billing.ai_cost.organization_failed", { organizationId: organization.id, code: (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : "unknown") });
      return;
    }
    for (const group of read.groups) {
      const tokens = group.inputTokens + group.outputTokens;
      const price = tokens > 0 ? priceAt(read.prices, group.model, new Date(`${group.day}T00:00:00Z`)) : null;
      if (tokens > 0 && !price) unpriced.add(group.model);
      const cost = price ? (group.inputTokens * price.inputMicrosPerMillion + group.outputTokens * price.outputMicrosPerMillion) / 1_000_000 : 0;
      for (const [map, key] of [[byDay, group.day], [byModel, group.model], [byFeature, group.feature], [null, ""]] as const) {
        const bucket = map ? map.get(key) ?? empty() : total;
        bucket.attempts += group.attempts;
        bucket.succeeded += group.succeeded;
        bucket.inputTokens += group.inputTokens;
        bucket.outputTokens += group.outputTokens;
        bucket.costMicros += cost;
        if (tokens > 0 && !price) bucket.unpricedTokens += tokens;
        if (map) map.set(key, bucket);
      }
    }
  });

  const finish = (totals: CostTotals): CostTotals => ({ ...totals, costMicros: Math.round(totals.costMicros) });
  const byCostDesc = (a: CostTotals, b: CostTotals) => b.costMicros - a.costMicros || (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens);
  // Every day of the window, those with no attempts included, oldest first.
  const dayRows: PlatformAiCost["byDay"] = [];
  for (let day = from.getTime(); day <= today.getTime(); day += DAY_MS) {
    const key = new Date(day).toISOString().slice(0, 10);
    dayRows.push({ day: key, ...finish(byDay.get(key) ?? empty()) });
  }
  return {
    asOf: now.toISOString(),
    days,
    from: from.toISOString(),
    to: to.toISOString(),
    organizations: { checked: organizations.length, truncated, failed },
    total: finish(total),
    byDay: dayRows,
    byModel: [...byModel].map(([model, totals]) => ({ model, ...finish(totals) })).sort(byCostDesc),
    byFeature: [...byFeature].map(([feature, totals]) => ({ feature, ...finish(totals) })).sort(byCostDesc),
    unpricedModels: [...unpriced].sort(),
  };
};
