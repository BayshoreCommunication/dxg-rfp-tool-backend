import { isPlanStaff, type PlanStaff } from "../../entitlements/application/manageOrganizationPlans";
import { FALLBACK_PLAN, type PlanCatalog } from "../../entitlements/domain/planCatalog";
import { periodKey } from "../../entitlements/domain/limits";
import { BillingError, effectOf, graceEnded, isPastDue, type BillingInterval } from "../domain/billing";
import type { BillingPrices, BillingSettings } from "./billing";

/* Subscriptions phase 5a: the admin billing overview. Platform-wide figures for RFPilot staff, read
   from what the organizations hold (MongoDB) and the plan change records billing and staff write:
   - organizations by plan, and how many of them pay through Stripe;
   - MRR and ARR at the plan versions' list prices (no discounts, tax or refunds: Stripe's own
     reports are the books), per currency;
   - this month's (UTC) new subscriptions, upgrades, downgrades, cancellations and fallbacks to the
     free trial after a failed payment, and staff plan changes;
   - failed payments: organizations in their grace period (with when it ends) and past it.
   Nothing about any organization's content or members; names and ids only for the grace list. */

export type OverviewOrganization = {
  id: string;
  name: string;
  kind: string;
  plan: string | null;
  planVersion: number | null;
  subscription: { status: string; interval: BillingInterval | null; pastDueSince: Date | null } | null;
};

export type PlanChangeRecord = {
  fromPlan: string | null;
  toPlan: string | null;
  /** "stripe" for a change billing applied, else a staff change. */
  source: "stripe" | "staff";
  /** The subscription's status when billing applied it (past_due on a fallback after the grace period). */
  subscriptionStatus: string | null;
};

export interface BillingOverviewSource {
  /** Every active organization, in id order after `afterId`. */
  organizations(afterId: string | null, limit: number): Promise<OverviewOrganization[]>;
  /** The plan changes recorded since `since` (at most `limit`; `truncated` when there were more). */
  planChanges(since: Date, limit: number): Promise<{ changes: PlanChangeRecord[]; truncated: boolean }>;
}

export type BillingOverview = {
  asOf: string;
  month: string;
  organizations: {
    total: number;
    /** Staff-held legacy organizations: no plan limits, never billed. */
    exempt: number;
    byPlan: Array<{ key: string; name: string; organizations: number; subscribed: number }>;
  };
  revenue: {
    /** Per currency, in cents, at list price. */
    byCurrency: Array<{ currency: string; mrrCents: number; arrCents: number; subscriptions: number }>;
    subscriptions: { month: number; year: number };
    /** Paying subscriptions whose plan version has no list price for their interval. */
    unpriced: number;
  };
  thisMonth: {
    newSubscriptions: number;
    upgrades: number;
    downgrades: number;
    cancellations: number;
    fellBackAfterGrace: number;
    staffChanges: number;
    /** More changes than were read: the counts are a lower bound. */
    truncated: boolean;
  };
  payments: {
    graceDays: number;
    /** Soonest end first, at most 100: `inGraceTotal` is how many there are. */
    inGrace: Array<{ organizationId: string; name: string; planName: string; pastDueSince: string; graceEndsAt: string }>;
    inGraceTotal: number;
    /** Past due and past the grace period: on the free trial until they pay. */
    pastGrace: number;
  };
};

const DAY_MS = 24 * 60 * 60 * 1000;
const LEGACY_HOLDING = "legacy_holding";
const MAX_CHANGES = 10_000;
const MAX_GRACE_LISTED = 100;

export const createBillingOverview = (dependencies: {
  source: BillingOverviewSource;
  prices: Pick<BillingPrices, "pricedVersion">;
  settings: Pick<BillingSettings, "graceDays">;
  catalog: () => Promise<PlanCatalog>;
  now?: () => Date;
}) => async (staff: PlanStaff): Promise<BillingOverview> => {
  if (!isPlanStaff(staff)) throw new BillingError("FORBIDDEN", "Only RFPilot staff can do this.", 403);
  const now = dependencies.now?.() ?? new Date();
  const [catalog, graceDays] = await Promise.all([dependencies.catalog(), dependencies.settings.graceDays()]);
  const nameOf = (key: string) => catalog.plans.get(key)?.name ?? key;

  const byPlan = new Map<string, { organizations: number; subscribed: number }>();
  const revenue = new Map<string, { mrrCents: number; subscriptions: number }>();
  const intervals = { month: 0, year: 0 };
  const inGrace: BillingOverview["payments"]["inGrace"] = [];
  let total = 0;
  let exempt = 0;
  let unpriced = 0;
  let pastGrace = 0;
  let inGraceTotal = 0;
  const priced = new Map<string, Awaited<ReturnType<BillingPrices["pricedVersion"]>>>();
  const versionPrices = async (key: string, version: number) => {
    const id = `${key}:${version}`;
    if (!priced.has(id)) priced.set(id, await dependencies.prices.pricedVersion(key, version));
    return priced.get(id) ?? null;
  };

  let afterId: string | null = null;
  // Pages of 500; the bound (five million) only keeps a broken cursor from looping.
  for (let page = 0; page < 10_000; page += 1) {
    const batch = await dependencies.source.organizations(afterId, 500);
    if (batch.length === 0) break;
    for (const organization of batch) {
      total += 1;
      if (organization.kind === LEGACY_HOLDING) { exempt += 1; continue; }
      const key = organization.plan && catalog.plans.has(organization.plan) ? organization.plan : FALLBACK_PLAN;
      const row = byPlan.get(key) ?? { organizations: 0, subscribed: 0 };
      row.organizations += 1;
      const subscription = organization.subscription;
      // Paying: a subscription that holds its plan (active, trialing, or past due in its grace period).
      const paying = subscription !== null && effectOf(subscription.status) === "subscribed" && key !== FALLBACK_PLAN;
      if (paying) {
        row.subscribed += 1;
        const interval = subscription.interval;
        const version = organization.planVersion ?? catalog.plans.get(key)?.version ?? null;
        const prices = interval && version ? await versionPrices(key, version) : null;
        const amount = interval ? prices?.amounts[interval] : undefined;
        if (!interval || !prices || prices.status !== "published" || typeof amount !== "number" || amount <= 0) {
          unpriced += 1;
        } else {
          intervals[interval] += 1;
          const currency = prices.currency.toLowerCase();
          const sum = revenue.get(currency) ?? { mrrCents: 0, subscriptions: 0 };
          sum.mrrCents += interval === "year" ? amount / 12 : amount;
          sum.subscriptions += 1;
          revenue.set(currency, sum);
        }
      }
      byPlan.set(key, row);
      if (subscription && isPastDue(subscription.status) && subscription.pastDueSince) {
        if (graceEnded(subscription.pastDueSince, graceDays, now) || key === FALLBACK_PLAN) {
          pastGrace += 1;
        } else {
          inGraceTotal += 1;
          inGrace.push({
            organizationId: organization.id,
            name: organization.name,
            planName: nameOf(key),
            pastDueSince: subscription.pastDueSince.toISOString(),
            graceEndsAt: new Date(subscription.pastDueSince.getTime() + graceDays * DAY_MS).toISOString(),
          });
        }
      }
    }
    afterId = batch[batch.length - 1].id;
    if (batch.length < 500) break;
  }

  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const { changes, truncated } = await dependencies.source.planChanges(monthStart, MAX_CHANGES);
  const thisMonth = { newSubscriptions: 0, upgrades: 0, downgrades: 0, cancellations: 0, fellBackAfterGrace: 0, staffChanges: 0, truncated };
  const order = (key: string | null) => (key ? catalog.plans.get(key)?.sortOrder ?? null : null);
  for (const change of changes) {
    if (change.source === "staff") { thisMonth.staffChanges += 1; continue; }
    const free = (key: string | null) => key === null || key === FALLBACK_PLAN;
    if (free(change.fromPlan) && !free(change.toPlan)) thisMonth.newSubscriptions += 1;
    else if (!free(change.fromPlan) && free(change.toPlan)) {
      if (isPastDue(change.subscriptionStatus)) thisMonth.fellBackAfterGrace += 1; else thisMonth.cancellations += 1;
    } else {
      const from = order(change.fromPlan);
      const to = order(change.toPlan);
      // Plans are ordered by tier in the catalog (sortOrder); an unknown plan counts as neither.
      if (from !== null && to !== null && to > from) thisMonth.upgrades += 1;
      else if (from !== null && to !== null && to < from) thisMonth.downgrades += 1;
    }
  }

  const plans = [...byPlan.entries()]
    .map(([key, row]) => ({ key, name: nameOf(key), ...row }))
    .sort((a, b) => (order(a.key) ?? 999) - (order(b.key) ?? 999) || a.key.localeCompare(b.key));
  return {
    asOf: now.toISOString(),
    month: periodKey(now),
    organizations: { total, exempt, byPlan: plans },
    revenue: {
      byCurrency: [...revenue.entries()]
        .map(([currency, sum]) => ({ currency, mrrCents: Math.round(sum.mrrCents), arrCents: Math.round(sum.mrrCents * 12), subscriptions: sum.subscriptions }))
        .sort((a, b) => b.mrrCents - a.mrrCents),
      subscriptions: intervals,
      unpriced,
    },
    thisMonth,
    payments: {
      graceDays,
      inGrace: inGrace.sort((a, b) => a.graceEndsAt.localeCompare(b.graceEndsAt)).slice(0, MAX_GRACE_LISTED),
      inGraceTotal,
      pastGrace,
    },
  };
};
