import mongoose from "mongoose";
import Organization from "../../../../modal/organizationModel";
import SecurityAuditEvent from "../../../../modal/securityAuditEventModel";
import { PLAN_AUDIT } from "../../entitlements/application/manageOrganizationPlans";
import { isBillingInterval } from "../domain/billing";
import type { BillingOverviewSource, OverviewOrganization, PlanChangeRecord } from "../application/billingOverview";
import type { ReconciliationChanges } from "../application/billingAlerts";

/* Phase 5a. The admin billing overview reads across organizations, for RFPilot staff only (the route
   is staff-only and the service checks the account): each active organization's plan and stored
   subscription state, and the plan change records of the month (action organization.plan_changed,
   written by billing and by staff plan changes; indexed by action and time). Only plan keys,
   statuses and dates are read: no customer content, members or Stripe ids. */

const oid = (value: string) => new mongoose.Types.ObjectId(value);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

export const mongoBillingOverview: BillingOverviewSource = {
  async organizations(afterId, limit) {
    const filter: Record<string, unknown> = { status: "active" };
    if (afterId) filter._id = { $gt: oid(afterId) };
    // scope-exempt: a staff-only platform report across every organization (phase 5a).
    const docs = await Organization.find(filter)
      .select("name kind plan planVersion subscription.status subscription.interval subscription.pastDueSince")
      .sort({ _id: 1 }).limit(limit).lean<Array<Record<string, unknown>>>();
    return docs.map((doc): OverviewOrganization => {
      const sub = doc.subscription as { status?: unknown; interval?: unknown; pastDueSince?: unknown } | null | undefined;
      return {
        id: String(doc._id),
        name: String(doc.name ?? ""),
        kind: String(doc.kind ?? "customer"),
        plan: text(doc.plan),
        planVersion: typeof doc.planVersion === "number" ? doc.planVersion : null,
        subscription: sub && text(sub.status)
          ? { status: String(sub.status), interval: isBillingInterval(sub.interval) ? sub.interval : null, pastDueSince: sub.pastDueSince instanceof Date ? sub.pastDueSince : null }
          : null,
      };
    });
  },

  async planChanges(since, limit) {
    // scope-exempt: a staff-only platform report across every organization (phase 5a).
    const docs = await SecurityAuditEvent.find({ action: PLAN_AUDIT.changed, createdAt: { $gte: since } })
      .select("metadata.fromPlan metadata.toPlan metadata.source metadata.subscriptionStatus")
      .sort({ createdAt: -1 }).limit(limit + 1).lean<Array<Record<string, unknown>>>();
    return {
      truncated: docs.length > limit,
      changes: docs.slice(0, limit).map((doc): PlanChangeRecord => {
        const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
        return {
          fromPlan: text(metadata.fromPlan),
          toPlan: text(metadata.toPlan),
          source: metadata.source === "stripe" ? "stripe" : "staff",
          subscriptionStatus: text(metadata.subscriptionStatus),
        };
      }),
    };
  },
};

/* Phase 5e. Plan changes the nightly check against Stripe made (billing writes them with
   metadata.billingSource "reconciliation"), newest first: each means a webhook was lost. */
export const mongoReconciliationChanges = async (since: Date, limit: number): Promise<ReconciliationChanges> => {
  // scope-exempt: a staff-only platform report across every organization (phase 5e).
  const docs = await SecurityAuditEvent.find({ action: PLAN_AUDIT.changed, "metadata.billingSource": "reconciliation", createdAt: { $gte: since } })
    .select("organizationId createdAt metadata.fromPlan metadata.toPlan")
    .sort({ createdAt: -1 }).limit(limit + 1).lean<Array<Record<string, unknown>>>();
  const changes = docs.slice(0, limit).flatMap((doc) => {
    const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
    return doc.createdAt instanceof Date && doc.organizationId
      ? [{ organizationId: String(doc.organizationId), at: doc.createdAt, fromPlan: text(metadata.fromPlan), toPlan: text(metadata.toPlan) }]
      : [];
  });
  return { changes, truncated: docs.length > limit };
};
