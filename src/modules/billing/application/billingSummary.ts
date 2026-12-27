import type { StaffBillingRow } from "../../entitlements/application/manageOrganizationPlans";
import { FALLBACK_PLAN, type CatalogPlan, type PlanCatalog } from "../../entitlements/domain/planCatalog";
import { entitlementsOf, isPlanExempt, planIdOf, planOf, type OrganizationPlanState } from "../../entitlements/domain/plans";
import { modeOf, periodKey, type EnforcementGate } from "../../entitlements/domain/limits";
import { hasOrganizationAction } from "../../identity/domain/authorizationPolicy";
import { BILLING_INTERVALS, BillingError, isLiveSubscription, isPastDue, type BillingInterval, type BillingStatus } from "../domain/billing";
import type { BillingGateway } from "../domain/gateway";
import type { BillingPrices, BillingSettings } from "./billing";

/* Subscriptions phase 4a: what the dashboard's Plan & billing page shows. Any member of the
   organization reads it (their own organization only, from the session); only the Owner is told
   they can act (billing:manage). It holds no Stripe ids, card or contact details: the plan, its
   usage, the subscription's dates, and the public plans with their prices. */

export type BillingAccountState = {
  plan: OrganizationPlanState;
  billingStatus: BillingStatus;
  subscription: {
    status: string; interval: BillingInterval | null; currentPeriodEnd: Date | null;
    cancelAtPeriodEnd: boolean; pastDueSince: Date | null;
  } | null;
  hasCustomer: boolean;
  seatsUsed: number;
  teamsUsed: number;
};

export interface BillingAccounts {
  /** The organization's plan state, subscription and counts, or null when it isn't active. */
  load(organizationId: string): Promise<BillingAccountState | null>;
  /** Credits used (consumed plus held by running calls) and staff adjustments, this month for a
      monthly allowance or all time; null when the organization has no usage records yet. */
  credits(organizationId: string, monthly: boolean): Promise<{ used: number; adjusted: number } | null>;
}

/** `enforced`: reaching the limit refuses the action. false while its plan check is report only
    (phase 2c switches), so the dashboard doesn't claim a stop that isn't happening. */
export type Meter = { used: number; limit: number | null; enforced: boolean };
export type OfferedPlan = {
  key: string;
  name: string;
  current: boolean;
  allowancePeriod: CatalogPlan["allowancePeriod"];
  limits: CatalogPlan["limits"];
  features: CatalogPlan["features"];
  /** Per interval: the price, and whether it can be bought online now (a Stripe price exists). */
  prices: Partial<Record<BillingInterval, { amountCents: number; currency: string; buyable: boolean }>>;
};
export type BillingSummary = {
  plan: { key: string; name: string; allowancePeriod: CatalogPlan["allowancePeriod"] };
  exempt: boolean;
  status: BillingStatus;
  subscription: {
    status: string; interval: BillingInterval | null; renewsAt: string | null;
    cancelsAtPeriodEnd: boolean; graceEndsAt: string | null;
  } | null;
  /** The month the monthly meters count ("YYYY-MM", UTC), or null for lifetime allowances. */
  period: string | null;
  usage: { proposals: Meter; aiCredits: Meter | null; seats: Meter; teams: Meter };
  plans: OfferedPlan[];
  /** The member can start a checkout or open the Stripe portal (the Owner). */
  canManage: boolean;
  /** Stripe is set up on this server. */
  billingAvailable: boolean;
  /** The organization has a Stripe customer, so the portal can open. */
  hasBillingAccount: boolean;
};

const MONGO_ID = /^[a-f0-9]{24}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export const createBillingSummary = (dependencies: {
  accounts: BillingAccounts;
  prices: BillingPrices;
  settings: BillingSettings;
  catalog: () => Promise<PlanCatalog>;
  gateway: () => BillingGateway | null;
  now?: () => Date;
}) => async (
  member: { organizationId: string; roles: readonly string[] },
  /** `plans: false` leaves the plan offers out (the Owner emails' hourly check needs only the meters). */
  options: { plans?: boolean } = {},
): Promise<BillingSummary> => {
  const now = dependencies.now?.() ?? new Date();
  const state = MONGO_ID.test(member.organizationId) ? await dependencies.accounts.load(member.organizationId) : null;
  if (!state) throw new BillingError("ORGANIZATION_NOT_FOUND", "The organization was not found.", 404);
  const catalog = await dependencies.catalog();
  const exempt = isPlanExempt(state.plan);
  const plan = planOf(state.plan, catalog);
  const key = planIdOf(state.plan, catalog);
  const monthly = plan.allowancePeriod === "monthly";
  const entitlements = entitlementsOf(state.plan, catalog);
  const creditLimit = exempt ? null : plan.limits.aiCredits;
  const credits = await dependencies.accounts.credits(member.organizationId, monthly);
  const gateway = dependencies.gateway();
  // A lifetime proposal allowance has always been enforced; every other limit follows its switch.
  const enforced = (gate: EnforcementGate) =>
    (gate === "proposals" && !monthly) || modeOf(catalog.enforcement, gate) === "enforce";

  const subscription = state.subscription;
  let graceEndsAt: string | null = null;
  if (subscription && isPastDue(subscription.status) && subscription.pastDueSince) {
    graceEndsAt = new Date(subscription.pastDueSince.getTime() + (await dependencies.settings.graceDays()) * DAY_MS).toISOString();
  }

  const offered = options.plans === false ? [] : [...catalog.plans.values()]
    .filter((entry) => entry.visibility === "public" && !entry.retired && entry.key !== FALLBACK_PLAN)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key));
  const plans: OfferedPlan[] = [];
  for (const entry of offered) {
    const priced = await dependencies.prices.pricedVersion(entry.key, entry.version);
    const prices: OfferedPlan["prices"] = {};
    for (const interval of BILLING_INTERVALS) {
      const amount = priced?.status === "published" ? priced.amounts[interval] : undefined;
      if (typeof amount !== "number" || amount <= 0) continue;
      const buyable = gateway ? (await dependencies.prices.priceFor(entry.key, entry.version, interval, gateway.livemode)) !== null : false;
      prices[interval] = { amountCents: amount, currency: priced!.currency, buyable };
    }
    plans.push({
      key: entry.key, name: entry.name, current: entry.key === key, allowancePeriod: entry.allowancePeriod,
      limits: entry.limits, features: entry.features, prices,
    });
  }

  return {
    plan: { key, name: plan.name, allowancePeriod: plan.allowancePeriod },
    exempt,
    status: state.billingStatus,
    subscription: subscription && (isLiveSubscription(subscription.status) || subscription.cancelAtPeriodEnd)
      ? {
        status: subscription.status,
        interval: subscription.interval,
        renewsAt: subscription.currentPeriodEnd ? subscription.currentPeriodEnd.toISOString() : null,
        cancelsAtPeriodEnd: subscription.cancelAtPeriodEnd,
        graceEndsAt,
      }
      : null,
    period: monthly ? periodKey(now) : null,
    usage: {
      proposals: { used: entitlements.proposals.created, limit: entitlements.proposals.limit, enforced: enforced("proposals") },
      aiCredits: creditLimit === null && !credits ? null : {
        used: Math.max(0, Math.round(credits?.used ?? 0)),
        limit: creditLimit === null ? null : Math.max(0, creditLimit + (credits?.adjusted ?? 0)),
        enforced: enforced("aiCredits"),
      },
      seats: { used: state.seatsUsed, limit: exempt ? null : plan.limits.seats, enforced: enforced("seats") },
      teams: { used: state.teamsUsed, limit: exempt ? null : plan.limits.teams, enforced: enforced("teams") },
    },
    plans,
    canManage: hasOrganizationAction(member.roles, "billing:manage") && !exempt,
    billingAvailable: gateway !== null,
    hasBillingAccount: state.hasCustomer,
  };
};

/** Phase 5b: the staff organization list's row, cut from the summary (no plan offers, no Stripe ids). */
export const staffBillingRow = (summary: BillingSummary): StaffBillingRow => ({
  status: summary.status,
  renewsAt: summary.subscription?.renewsAt ?? null,
  cancelsAtPeriodEnd: summary.subscription?.cancelsAtPeriodEnd ?? false,
  graceEndsAt: summary.subscription?.graceEndsAt ?? null,
  period: summary.period,
  usage: {
    proposals: { used: summary.usage.proposals.used, limit: summary.usage.proposals.limit },
    aiCredits: summary.usage.aiCredits ? { used: summary.usage.aiCredits.used, limit: summary.usage.aiCredits.limit } : null,
    seats: { used: summary.usage.seats.used, limit: summary.usage.seats.limit },
  },
});
