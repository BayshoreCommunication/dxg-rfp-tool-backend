import mongoose from "mongoose";
import Organization from "../../../../modal/organizationModel";
import SecurityAuditEvent from "../../../../modal/securityAuditEventModel";
import { PLAN_AUDIT } from "../../entitlements/application/manageOrganizationPlans";
import type { BillingOrganization, BillingOrganizations } from "../application/billing";

/* Subscriptions phase 3a. Every query names the organization it acts on: the Owner's own
   organization (checkout, portal) or the one a signed Stripe event's subscription names and whose
   stored customer matches (webhook). */

const FIELDS = "name kind plan stripeCustomerId subscription";
const oid = (value: string) => new mongoose.Types.ObjectId(value);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

const record = (doc: Record<string, unknown>): BillingOrganization => {
  const subscription = doc.subscription as { id?: unknown; status?: unknown } | null | undefined;
  return {
    id: String(doc._id),
    name: String(doc.name ?? ""),
    kind: String(doc.kind ?? "customer"),
    plan: text(doc.plan),
    stripeCustomerId: text(doc.stripeCustomerId),
    subscription: subscription && text(subscription.id) && text(subscription.status)
      ? { id: String(subscription.id), status: String(subscription.status) }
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
          .select("plan").session(session).lean<Record<string, unknown>>();
        if (!before) return;
        const fromPlan = text(before.plan);
        const set: Record<string, unknown> = {
          billingStatus: update.billingStatus,
          subscription: { ...update.subscription, lastEventId: update.eventId, updatedAt: new Date() },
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
            reason: "stripe_subscription",
            correlationId: update.eventId,
            metadata: {
              fromPlan,
              toPlan,
              toPlanVersion: update.plan.version,
              source: "stripe",
              subscriptionStatus: update.subscription.status,
              stripeEventId: update.eventId,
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
};
