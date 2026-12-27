import mongoose from "mongoose";
import Organization from "../../../../modal/organizationModel";
import OrganizationMembership from "../../../../modal/organizationMembershipModel";
import Team from "../../../../modal/teamModel";
import { balanceOf } from "../../entitlements/infrastructure/postgresCreditLimit";
import { creditsHeldForLimit, withOrganizationTenant } from "../../usageMetering/usageLedger";
import { isBillingInterval, type BillingStatus } from "../domain/billing";
import type { BillingAccounts } from "../application/billingSummary";

/* Phase 4a. Reads only the caller's own organization (its id comes from the session): its plan
   state and subscription dates (MongoDB), its member and team counts as the seat and team checks
   count them, and its credits as the credit check counts them (Postgres, under its tenant). */

const STATUSES: readonly BillingStatus[] = ["none", "active", "past_due", "canceled"];
const date = (value: unknown) => (value instanceof Date ? value : null);

export const billingAccounts: BillingAccounts = {
  async load(organizationId) {
    if (!mongoose.isValidObjectId(organizationId)) return null;
    const id = new mongoose.Types.ObjectId(organizationId);
    const doc = await Organization.findOne({ _id: id, status: "active" })
      .select("kind plan planVersion proposalsCreated proposalPeriod billingStatus subscription stripeCustomerId")
      .lean<Record<string, unknown>>();
    if (!doc) return null;
    const [seatsUsed, teamsUsed] = await Promise.all([
      OrganizationMembership.countDocuments({ organizationId: id, status: "active" }),
      Team.countDocuments({ organizationId: id, archived: { $ne: true } }),
    ]);
    const sub = doc.subscription as Record<string, unknown> | null | undefined;
    return {
      plan: {
        kind: typeof doc.kind === "string" ? doc.kind : null,
        plan: typeof doc.plan === "string" ? doc.plan : null,
        planVersion: typeof doc.planVersion === "number" ? doc.planVersion : null,
        proposalsCreated: typeof doc.proposalsCreated === "number" ? doc.proposalsCreated : null,
        proposalPeriod: (doc.proposalPeriod as { key?: string; count?: number } | null | undefined) ?? null,
      },
      billingStatus: STATUSES.includes(doc.billingStatus as BillingStatus) ? (doc.billingStatus as BillingStatus) : "none",
      subscription: sub && typeof sub.status === "string"
        ? {
          status: sub.status,
          interval: isBillingInterval(sub.interval) ? sub.interval : null,
          currentPeriodEnd: date(sub.currentPeriodEnd),
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd === true,
          pastDueSince: date(sub.pastDueSince),
        }
        : null,
      hasCustomer: typeof doc.stripeCustomerId === "string",
      seatsUsed,
      teamsUsed,
    };
  },

  async credits(organizationMongoId, monthly) {
    try {
      return await withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
        const [balance, held] = await Promise.all([balanceOf(c, organizationId, monthly), creditsHeldForLimit(c, organizationId)]);
        return { used: Math.max(0, balance.consumed) + Math.max(0, held), adjusted: balance.adjusted };
      });
    } catch (error) {
      // No Postgres row yet: nothing used, and the page still shows.
      if ((error as { code?: unknown })?.code === "ORGANIZATION_NOT_READY") return null;
      throw error;
    }
  },
};
