import mongoose from "mongoose";
import Organization from "../../../../modal/organizationModel";
import SecurityAuditEvent from "../../../../modal/securityAuditEventModel";
import { FALLBACK_PLAN } from "../../entitlements/domain/planCatalog";
import { LIVE_SUBSCRIPTION_STATUSES } from "../domain/billing";
import { PLAN_AUDIT } from "../../entitlements/application/manageOrganizationPlans";
import type { BillingOrganization, BillingOrganizations } from "../application/billing";

/* Subscriptions phases 3a and 3b. Every query names the organization it acts on: the Owner's own
   organization (checkout, portal) or the one a signed Stripe event's subscription names and whose
   stored customer matches (webhook). */

const FIELDS = "name kind plan stripeCustomerId subscription";
const oid = (value: string) => new mongoose.Types.ObjectId(value);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

const record = (doc: Record<string, unknown>): BillingOrganization => {
  const subscription = doc.subscription as { id?: unknown; status?: unknown; pastDueSince?: unknown } | null | undefined;
  return {
    id: String(doc._id),
    name: String(doc.name ?? ""),
    kind: String(doc.kind ?? "customer"),
    plan: text(doc.plan),
    stripeCustomerId: text(doc.stripeCustomerId),
    subscription: subscription && text(subscription.id) && text(subscription.status)
      ? { id: String(subscription.id), status: String(subscription.status), pastDueSince: subscription.pastDueSince instanceof Date ? subscription.pastDueSince : null }
      : null,
  };
};

export const mongoBillingOrganizations: BillingOrganizations = {
  async find(organizationId) {
    const doc = await Organization.findOne({ _id: oid(organizationId) }).select(FIELDS).lean<Record<string, unknown>>();
    return doc ? record(doc) : null;
  },

  async setCustomer(organizationId, customerId) {
    await Organization.updateOne(
      { _id: oid(organizationId), stripeCustomerId: { $not: { $type: "string" } } },
      { $set: { stripeCustomerId: customerId } },
      { runValidators: true },
    );
    const doc = await Organization.findOne({ _id: oid(organizationId) }).select("stripeCustomerId").lean<Record<string, unknown>>();
    return doc ? text(doc.stripeCustomerId) : null;
  },

  async applySubscription(organizationId, customerId, update) {
    const session = await mongoose.startSession();
    let result: { fromPlan: string | null; toPlan: string | null } | null = null;
    try {
      await session.withTransaction(async () => {
        result = null;
        const before = await Organization.findOne({ _id: oid(organizationId), stripeCustomerId: customerId })
          .select("plan subscription.lastEventId").session(session).lean<Record<string, unknown>>();
        if (!before) return;
        const fromPlan = text(before.plan);
        const lastEventId = text((before.subscription as { lastEventId?: unknown } | undefined)?.lastEventId);
        const set: Record<string, unknown> = {
          billingStatus: update.billingStatus,
          // A check that found nothing new keeps the last Stripe event id it had.
          subscription: { ...update.subscription, lastEventId: update.eventId ?? lastEventId, updatedAt: new Date() },
        };
        if (update.plan) {
          set.plan = update.plan.key;
          set.planVersion = update.plan.version;
        }
        const updated = await Organization.updateOne(
          { _id: oid(organizationId), stripeCustomerId: customerId },
          { $set: set },
          { session, runValidators: true },
        );
        if (updated.matchedCount !== 1) return;
        const toPlan = update.plan?.key ?? fromPlan;
        if (update.plan && toPlan !== fromPlan) {
          await SecurityAuditEvent.create([{
            organizationId: oid(organizationId),
            actorUserId: null,
            action: PLAN_AUDIT.changed,
            targetType: "organization",
            targetId: organizationId,
            decision: "allowed",
            reason: update.source === "stripe_webhook" ? "stripe_subscription" : `stripe_${update.source}`,
            correlationId: update.eventId ?? `billing-${update.source}`,
            metadata: {
              fromPlan,
              toPlan,
              toPlanVersion: update.plan.version,
              source: "stripe",
              subscriptionStatus: update.subscription.status,
              stripeEventId: update.eventId,
              billingSource: update.source,
            },
          }], { session });
        }
        result = { fromPlan, toPlan };
      });
    } finally {
      await session.endSession();
    }
    return result;
  },

  async withSubscription({ afterId, limit, pastDueBefore }) {
    const filter: Record<string, unknown> = { "subscription.id": { $type: "string" }, stripeCustomerId: { $type: "string" } };
    if (afterId) filter._id = { $gt: oid(afterId) };
    // A subscription stored as ended has done its work (the plan is staff's now): only live ones
    // are checked, which still catches a cancellation whose webhook was lost.
    filter["subscription.status"] = { $in: [...LIVE_SUBSCRIPTION_STATUSES] };
    if (pastDueBefore) {
      // Still past due, past the cutoff, and not yet on the free trial.
      filter["subscription.status"] = { $in: ["past_due", "unpaid"] };
      filter["subscription.pastDueSince"] = { $lte: pastDueBefore };
      filter.plan = { $nin: [FALLBACK_PLAN, null] };
    }
    const docs = await Organization.find(filter).select("subscription.id").sort({ _id: 1 }).limit(limit).lean<Array<Record<string, unknown>>>();
    return docs.map((doc) => ({ id: String(doc._id), subscriptionId: String((doc.subscription as { id: string }).id) }));
  },
};
