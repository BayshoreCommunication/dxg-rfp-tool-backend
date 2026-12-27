import { isPlanStaff, type PlanStaff } from "../../entitlements/application/manageOrganizationPlans";
import { FALLBACK_PLAN } from "../../entitlements/domain/planCatalog";
import { periodKey } from "../../entitlements/domain/limits";
import type { OrganizationUsage } from "../../usageMetering/application";
import { BillingError } from "../domain/billing";
import type { BillingGateway, GatewayInvoice } from "../domain/gateway";
import type { BillingPrices } from "./billing";
import { staffBillingRow, type BillingSummary } from "./billingSummary";

/* Subscriptions phase 5c: one customer organization's Usage and billing tab, for RFPilot staff.
   One read per page view, recorded in the staff organization before anything is returned (as the
   account detail read is); the customer's audit log has no entry for it. It holds:
   - the plan and billing state, and use against the plan's limits (from the billing summary);
   - the last six months of AI usage by month, feature and member (names only), with provider cost;
   - this month's AI cost against the plan's monthly list price, so staff see the margin;
   - a link to the Stripe customer and the latest invoices, when Stripe is set up. A Stripe failure
     leaves the invoices unavailable and the rest of the page standing.
   Read-only: nothing here changes the organization. */

export const ORGANIZATION_BILLING_AUDIT = { read: "platform.organization_billing.read" } as const;

const MONGO_ID = /^[a-f0-9]{24}$/;
const USAGE_MONTHS = 6;
const INVOICE_LIMIT = 12;

export type StaffInvoice = Omit<GatewayInvoice, "created"> & { created: string; dashboardUrl: string };

export type OrganizationBillingDetail = {
  organizationId: string;
  plan: { key: string; name: string; version: number | null; allowancePeriod: string };
  exempt: boolean;
  billing: ReturnType<typeof staffBillingRow>;
  interval: "month" | "year" | null;
  /** The plan version's list price as a monthly amount (a yearly price over 12), or null when unpaid or unpriced. */
  revenue: { monthlyCents: number; currency: string } | null;
  margin: {
    month: string;
    /** Provider cost of this month's AI runs, in micro-dollars; null when a model had no price. */
    aiCostMicros: number | null;
    credits: number;
  };
  usage: {
    from: string;
    to: string;
    byMonth: OrganizationUsage["byMonth"];
    byFeature: OrganizationUsage["byFeature"];
    byMember: Array<Omit<OrganizationUsage["byMember"][number], "email">>;
    total: OrganizationUsage["total"];
    unpricedModels: string[];
    unratedRuns: number;
  };
  stripe: { dashboardUrl: string } | null;
  invoices: { available: true; items: StaffInvoice[] } | { available: false } | null;
};

export type BillingAuditWriter = {
  append(event: {
    organizationId: string; actorUserId: string; action: string; targetType: string; targetId: string;
    decision: "allowed"; reason: string; correlationId: string; metadata: Record<string, unknown>;
  }): Promise<unknown>;
};

const dashboard = (livemode: boolean, path: string) => `https://dashboard.stripe.com/${livemode ? "" : "test/"}${path}`;
const day = (date: Date) => date.toISOString().slice(0, 10);

export const createOrganizationBilling = (dependencies: {
  /** The organization's stored Stripe customer and plan version; null when there is no such active organization. */
  customers: { of(organizationId: string): Promise<{ customerId: string | null; planVersion: number | null } | null> };
  summarize: (organizationId: string) => Promise<BillingSummary>;
  usage: (staff: PlanStaff, organizationId: string, query: { from: string; to: string }) => Promise<OrganizationUsage>;
  prices: Pick<BillingPrices, "pricedVersion">;
  gateway: () => BillingGateway | null;
  audit: BillingAuditWriter;
  now?: () => Date;
  log?: (event: string, details: Record<string, unknown>) => void;
}) => async (staff: PlanStaff, organizationId: unknown): Promise<OrganizationBillingDetail> => {
  if (!isPlanStaff(staff)) throw new BillingError("FORBIDDEN", "Only RFPilot staff can do this.", 403);
  if (typeof organizationId !== "string" || !MONGO_ID.test(organizationId)) {
    throw new BillingError("INVALID_ORGANIZATION_ID", "That is not an organization id.", 400);
  }
  const customer = await dependencies.customers.of(organizationId);
  if (!customer) throw new BillingError("ORGANIZATION_NOT_FOUND", "The organization was not found.", 404);

  // Recorded before anything is read or returned; if the event can't be written the read fails.
  await dependencies.audit.append({
    organizationId: staff.organizationId,
    actorUserId: staff.adminId,
    action: ORGANIZATION_BILLING_AUDIT.read,
    targetType: "organization",
    targetId: organizationId,
    decision: "allowed",
    reason: "organization_billing_detail",
    correlationId: staff.correlationId,
    metadata: { agentAccountType: "admin" },
  });

  const now = dependencies.now?.() ?? new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (USAGE_MONTHS - 1), 1));
  const [summary, usage] = await Promise.all([
    dependencies.summarize(organizationId),
    dependencies.usage(staff, organizationId, { from: day(from), to: day(now) }),
  ]);

  const interval = summary.subscription?.interval ?? null;
  let revenue: OrganizationBillingDetail["revenue"] = null;
  const version = customer.planVersion;
  if (summary.subscription && interval && version && summary.plan.key !== FALLBACK_PLAN) {
    const priced = await dependencies.prices.pricedVersion(summary.plan.key, version);
    const amount = priced?.status === "published" ? priced.amounts[interval] : undefined;
    if (typeof amount === "number" && amount > 0 && priced) {
      revenue = { monthlyCents: Math.round(interval === "year" ? amount / 12 : amount), currency: priced.currency.toLowerCase() };
    }
  }

  const month = periodKey(now);
  const thisMonth = usage.byMonth.find((row) => row.month === month);
  const gateway = dependencies.gateway();
  let invoices: OrganizationBillingDetail["invoices"] = null;
  if (gateway && customer.customerId) {
    try {
      const items = await gateway.listInvoices(customer.customerId, INVOICE_LIMIT);
      invoices = {
        available: true,
        items: items.map((invoice) => ({
          ...invoice,
          created: new Date(invoice.created * 1000).toISOString(),
          dashboardUrl: dashboard(gateway.livemode, `invoices/${encodeURIComponent(invoice.id)}`),
        })),
      };
    } catch (error) {
      dependencies.log?.("billing.organization_invoices_unavailable", { reason: error instanceof Error ? error.name : "unknown" });
      invoices = { available: false };
    }
  }

  return {
    organizationId,
    plan: { key: summary.plan.key, name: summary.plan.name, version, allowancePeriod: summary.plan.allowancePeriod },
    exempt: summary.exempt,
    billing: staffBillingRow(summary),
    interval,
    revenue,
    margin: { month, aiCostMicros: thisMonth ? thisMonth.costMicros : 0, credits: thisMonth?.credits ?? 0 },
    usage: {
      from: usage.from,
      to: usage.to,
      byMonth: usage.byMonth,
      byFeature: usage.byFeature,
      // Names only: the tab needs who used the credits, not how to reach them.
      byMember: usage.byMember.map(({ email: _email, ...member }) => member),
      total: usage.total,
      unpricedModels: usage.unpricedModels,
      unratedRuns: usage.unratedRuns,
    },
    stripe: gateway && customer.customerId ? { dashboardUrl: dashboard(gateway.livemode, `customers/${encodeURIComponent(customer.customerId)}`) } : null,
    invoices,
  };
};
