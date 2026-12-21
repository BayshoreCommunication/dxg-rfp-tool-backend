import { isPlanStaff, type PlanStaff } from "../../entitlements/application/manageOrganizationPlans";
import { FALLBACK_PLAN, type PlanCatalog } from "../../entitlements/domain/planCatalog";
import { periodKey } from "../../entitlements/domain/limits";
import type { OrganizationCost } from "../../usageMetering/application";
import { BillingError, effectOf } from "../domain/billing";
import type { BillingPrices } from "./billing";
import type { OverviewOrganization } from "./billingOverview";
import type { BillingAuditWriter } from "./organizationBilling";

/* Subscriptions phase 5e: the staff billing alerts. Worked out when staff open the page, from what
   RFPilot already records; nothing is stored, sent or changed. Four kinds:
   - usage_spike: yesterday's or today's AI credits (UTC days) at least SPIKE_MULTIPLE times the
     organization's daily average over the 30 days before yesterday, and at least SPIKE_MIN_CREDITS;
   - ai_cost_over_revenue: this month's AI provider cost above what the organization pays a month at
     its plan's list price, or above FREE_COST_LIMIT_MICROS when it doesn't pay at all;
   - webhook_stuck: Stripe webhooks recorded but never finished, WEBHOOK_STUCK_MINUTES after they came
     in (the event was received; applying it failed, and Stripe retries);
   - reconciliation_change: plan changes the nightly check against Stripe had to make, which mean a
     webhook was lost (status-only corrections are not recorded, so they are not listed).
   It reads every active customer organization up to MAX_ORGANIZATIONS (says when there were more).
   Each organization's usage and webhooks are read under its own tenant (RLS). Names, ids, dates and
   figures only: no member, content or Stripe id. One event in the staff organization per read. */

export const BILLING_ALERTS_AUDIT = { read: "platform.billing_alerts.read" } as const;

export const ALERT_THRESHOLDS = {
  spikeMultiple: 5,
  spikeMinCredits: 100,
  baselineDays: 30,
  webhookStuckMinutes: 15,
  /** $10: an organization that pays nothing is listed once its AI costs more than this in a month. */
  freeCostLimitMicros: 10_000_000,
} as const;

export const MAX_ORGANIZATIONS = 1_000;
const MAX_RECONCILIATIONS = 200;
const CONCURRENCY = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
const LEGACY_HOLDING = "legacy_holding";

export type AlertSignals = {
  /** AI credits charged per UTC day (YYYY-MM-DD), days with none left out. */
  days: Array<{ day: string; credits: number }>;
  /** Webhooks received before `stuckBefore` (and since `from`) that never finished. */
  stuckWebhooks: { count: number; oldest: Date | null };
};

export interface AlertSignalSource {
  /** One organization's signals, read under its tenant. No Postgres record yet: no signals. */
  of(organizationId: string, window: { from: Date; now: Date; stuckBefore: Date }): Promise<AlertSignals>;
}

export type ReconciliationChange = { organizationId: string; at: Date; fromPlan: string | null; toPlan: string | null };
export type ReconciliationChanges = { changes: ReconciliationChange[]; truncated: boolean };

export type BillingAlert =
  | {
      kind: "usage_spike";
      organizationId: string;
      name: string;
      day: string;
      credits: number;
      /** Credits over the baseline days (the 30 before yesterday), and that over 30, to 0.1. */
      baselineCredits: number;
      dailyAverage: number;
    }
  | {
      kind: "ai_cost_over_revenue";
      organizationId: string;
      name: string;
      month: string;
      /** Provider cost so far this month; a lower bound when `costComplete` is false. */
      costMicros: number;
      costComplete: boolean;
      /** What the organization pays a month at list price, in cents; null when it pays nothing. */
      revenueMonthlyCents: number | null;
      /** "year" when the monthly figure is a yearly price over 12. */
      interval: "month" | "year" | null;
    }
  | { kind: "webhook_stuck"; organizationId: string; name: string; count: number; oldestReceivedAt: string }
  | {
      kind: "reconciliation_change";
      organizationId: string;
      /** Null when the organization wasn't among those checked (inactive, legacy holding or past the cap). */
      name: string | null;
      at: string;
      fromPlan: string | null;
      toPlan: string | null;
      /** The plans' names in the catalog; null for a key the catalog doesn't have. */
      fromPlanName: string | null;
      toPlanName: string | null;
    };

export type BillingAlerts = {
  asOf: string;
  thresholds: typeof ALERT_THRESHOLDS;
  organizations: {
    checked: number;
    /** More active organizations than were checked. */
    truncated: boolean;
    /** Organizations whose usage or webhooks couldn't be read: their alerts may be missing. */
    failed: number;
  };
  /** Paying organizations whose cost was compared with nothing: a price outside US dollars, or none on record. */
  costNotCompared: number;
  /** Reconciliation changes are the last `baselineDays` days, at most `limit`; `truncated` when there were more. */
  reconciliations: { limit: number; truncated: boolean };
  alerts: BillingAlert[];
  counts: Record<BillingAlert["kind"], number>;
};

const dayKey = (date: Date) => date.toISOString().slice(0, 10);
const startOfDay = (date: Date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

/** Runs `work` over `items`, `limit` at a time, keeping the order of the answers. */
const pooled = async <T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  }));
  return results;
};

/** The spike for one day, or null: at least the floor, and at least the multiple of the average. */
export const spikeOf = (credits: number, dailyAverage: number): boolean =>
  credits >= ALERT_THRESHOLDS.spikeMinCredits && credits >= ALERT_THRESHOLDS.spikeMultiple * dailyAverage;

export const createBillingAlerts = (dependencies: {
  /** Every active organization, in id order after `afterId` (the 5a overview source). */
  organizations(afterId: string | null, limit: number): Promise<OverviewOrganization[]>;
  signals: AlertSignalSource;
  cost: (organizationId: string, window: { from: Date; to: Date }) => Promise<OrganizationCost>;
  reconciliations: (since: Date, limit: number) => Promise<ReconciliationChanges>;
  prices: Pick<BillingPrices, "pricedVersion">;
  catalog: () => Promise<PlanCatalog>;
  audit: BillingAuditWriter;
  now?: () => Date;
  log?: (event: string, details: Record<string, unknown>) => void;
}) => async (staff: PlanStaff): Promise<BillingAlerts> => {
  if (!isPlanStaff(staff)) throw new BillingError("FORBIDDEN", "Only RFPilot staff can do this.", 403);
  // Recorded before anything is read; if the event can't be written the read fails.
  await dependencies.audit.append({
    organizationId: staff.organizationId,
    actorUserId: staff.adminId,
    action: BILLING_ALERTS_AUDIT.read,
    targetType: "platform",
    targetId: "billing_alerts",
    decision: "allowed",
    reason: "billing_alerts",
    correlationId: staff.correlationId,
    metadata: { agentAccountType: "admin" },
  });

  const now = dependencies.now?.() ?? new Date();
  const today = startOfDay(now);
  const yesterday = new Date(today.getTime() - DAY_MS);
  const baselineFrom = new Date(yesterday.getTime() - ALERT_THRESHOLDS.baselineDays * DAY_MS);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const from = baselineFrom < monthStart ? baselineFrom : monthStart;
  const stuckBefore = new Date(now.getTime() - ALERT_THRESHOLDS.webhookStuckMinutes * 60_000);
  const month = periodKey(now);
  const catalog = await dependencies.catalog();

  const organizations: OverviewOrganization[] = [];
  let truncated = false;
  let afterId: string | null = null;
  // Pages of 500 until one comes back short, or one more than the cap is seen.
  for (let page = 0; page < 10_000; page += 1) {
    const batch = await dependencies.organizations(afterId, 500);
    for (const organization of batch) {
      if (organization.kind === LEGACY_HOLDING) continue;
      if (organizations.length === MAX_ORGANIZATIONS) { truncated = true; break; }
      organizations.push(organization);
    }
    if (batch.length < 500 || truncated) break;
    afterId = batch[batch.length - 1].id;
  }

  const monthlyRevenue = async (organization: OverviewOrganization): Promise<{ cents: number | null; compared: boolean; interval: "month" | "year" | null }> => {
    const key = organization.plan && catalog.plans.has(organization.plan) ? organization.plan : FALLBACK_PLAN;
    const subscription = organization.subscription;
    const paying = subscription !== null && effectOf(subscription.status) === "subscribed" && key !== FALLBACK_PLAN;
    if (!paying) return { cents: null, compared: true, interval: null };
    const version = organization.planVersion ?? catalog.plans.get(key)?.version ?? null;
    const interval = subscription.interval;
    const priced = interval && version ? await dependencies.prices.pricedVersion(key, version) : null;
    const amount = interval && priced?.status === "published" ? priced.amounts[interval] : undefined;
    // Provider cost is in US dollars: a price in another currency isn't compared with it.
    if (!interval || !priced || typeof amount !== "number" || amount <= 0 || priced.currency.toLowerCase() !== "usd") {
      return { cents: null, compared: false, interval: null };
    }
    return { cents: Math.round(interval === "year" ? amount / 12 : amount), compared: true, interval };
  };

  let failed = 0;
  let costNotCompared = 0;
  const alerts: BillingAlert[] = [];
  const found = await pooled(organizations, CONCURRENCY, async (organization): Promise<BillingAlert[]> => {
    const own: BillingAlert[] = [];
    try {
      const signals = await dependencies.signals.of(organization.id, { from, now, stuckBefore });
      const credits = new Map(signals.days.map((row) => [row.day, row.credits]));
      let baseline = 0;
      for (const [day, value] of credits) if (day >= dayKey(baselineFrom) && day < dayKey(yesterday)) baseline += value;
      const dailyAverage = baseline / ALERT_THRESHOLDS.baselineDays;
      // The larger of the two days, so an organization is listed once.
      const spike = [dayKey(yesterday), dayKey(today)]
        .map((day) => ({ day, credits: credits.get(day) ?? 0 }))
        .filter((row) => spikeOf(row.credits, dailyAverage))
        .sort((a, b) => b.credits - a.credits)[0];
      if (spike) own.push({ kind: "usage_spike", organizationId: organization.id, name: organization.name, ...spike, baselineCredits: baseline, dailyAverage: Math.round(dailyAverage * 10) / 10 });
      if (signals.stuckWebhooks.count > 0 && signals.stuckWebhooks.oldest) {
        own.push({ kind: "webhook_stuck", organizationId: organization.id, name: organization.name, count: signals.stuckWebhooks.count, oldestReceivedAt: signals.stuckWebhooks.oldest.toISOString() });
      }

      let monthCredits = 0;
      for (const [day, value] of credits) if (day >= dayKey(monthStart)) monthCredits += value;
      // Cost is read only for organizations that used AI this month: it loads each run.
      if (monthCredits > 0) {
        const revenue = await monthlyRevenue(organization);
        if (!revenue.compared) {
          costNotCompared += 1;
        } else {
          const cost = await dependencies.cost(organization.id, { from: monthStart, to: now });
          const costMicros = cost.costMicros ?? cost.floorMicros;
          // Cents are 10,000 micro-dollars.
          const limit = revenue.cents === null ? ALERT_THRESHOLDS.freeCostLimitMicros : revenue.cents * 10_000;
          if (costMicros > limit) {
            own.push({ kind: "ai_cost_over_revenue", organizationId: organization.id, name: organization.name, month, costMicros, costComplete: cost.costMicros !== null, revenueMonthlyCents: revenue.cents, interval: revenue.interval });
          }
        }
      }
    } catch (error) {
      failed += 1;
      dependencies.log?.("billing.alerts.organization_failed", { organizationId: organization.id, code: (error as { code?: unknown })?.code ?? (error instanceof Error ? error.name : "unknown") });
    }
    return own;
  });
  for (const list of found) alerts.push(...list);

  const names = new Map(organizations.map((organization) => [organization.id, organization.name]));
  const reconciliations = await dependencies.reconciliations(new Date(today.getTime() - ALERT_THRESHOLDS.baselineDays * DAY_MS), MAX_RECONCILIATIONS);
  const planName = (key: string | null) => (key ? catalog.plans.get(key)?.name ?? null : null);
  for (const change of reconciliations.changes) {
    alerts.push({
      kind: "reconciliation_change",
      organizationId: change.organizationId,
      name: names.get(change.organizationId) ?? null,
      at: change.at.toISOString(),
      fromPlan: change.fromPlan,
      toPlan: change.toPlan,
      fromPlanName: planName(change.fromPlan),
      toPlanName: planName(change.toPlan),
    });
  }

  const counts: BillingAlerts["counts"] = { usage_spike: 0, ai_cost_over_revenue: 0, webhook_stuck: 0, reconciliation_change: 0 };
  for (const alert of alerts) counts[alert.kind] += 1;
  return {
    asOf: now.toISOString(),
    thresholds: ALERT_THRESHOLDS,
    organizations: { checked: organizations.length, truncated, failed },
    costNotCompared,
    reconciliations: { limit: MAX_RECONCILIATIONS, truncated: reconciliations.truncated },
    alerts,
    counts,
  };
};
