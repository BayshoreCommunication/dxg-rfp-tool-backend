import mongoose from "mongoose";
import Admin from "../../../../modal/adminModel";
import Organization from "../../../../modal/organizationModel";
import SecurityAuditEvent from "../../../../modal/securityAuditEventModel";
import { blockedSince } from "../../organizationBlock/domain";
import { isLiveSubscription, LIVE_SUBSCRIPTION_STATUSES } from "../../billing/domain/billing";
import {
  PLAN_AUDIT,
  type BillingFilter,
  type OrganizationPlanDirectory,
  type OrganizationPlanRecord,
  type PlanChangeRecord,
} from "../application/manageOrganizationPlans";

/* ORG-603. These reads and the plan write span organizations by design: only RFPilot staff reach
   them (routes/adminOrganizationPlansRoute.ts), and every query names the organization id it
   acts on or lists customer organizations for the staff directory. Nothing here reads the
   caller's tenant context, and nothing reads an organization's RFPs or members. */

const FIELDS = "name slug status kind plan planVersion proposalsCreated createdAt blocked subscription";
const CUSTOMER = { kind: { $ne: "legacy_holding" as const } };

const oid = (value: string) => new mongoose.Types.ObjectId(value);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const record = (doc: Record<string, unknown>): OrganizationPlanRecord => ({
  id: String(doc._id),
  name: String(doc.name ?? ""),
  slug: String(doc.slug ?? ""),
  status: String(doc.status ?? "active"),
  kind: String(doc.kind ?? "customer"),
  plan: text(doc.plan),
  planVersion: typeof doc.planVersion === "number" ? doc.planVersion : null,
  proposalsCreated: typeof doc.proposalsCreated === "number" ? doc.proposalsCreated : null,
  createdAt: doc.createdAt instanceof Date ? doc.createdAt : null,
  blockedAt: blockedSince(doc),
  billedByStripe: isLiveSubscription((doc.subscription as { status?: unknown } | null | undefined)?.status),
});

/* The staff list's billing filters over the stored Stripe subscription (phase 5b):
   - active: a subscription that holds its plan and isn't set to end;
   - past_due: a failed payment (past due or unpaid);
   - canceling: set to end at the period's end;
   - none: no live subscription (never subscribed, or ended). */
const PAST_DUE = ["past_due", "unpaid"];
export const billingFilterOf = (billing: BillingFilter): Record<string, unknown> => {
  if (billing === "active") return { "subscription.status": { $in: ["active", "trialing"] }, "subscription.cancelAtPeriodEnd": { $ne: true } };
  if (billing === "past_due") return { "subscription.status": { $in: PAST_DUE } };
  if (billing === "canceling") return { "subscription.status": { $in: [...LIVE_SUBSCRIPTION_STATUSES] }, "subscription.cancelAtPeriodEnd": true };
  return { "subscription.status": { $nin: [...LIVE_SUBSCRIPTION_STATUSES] } };
};

export const isValidOrganizationId = (value: string) => /^[a-f0-9]{24}$/i.test(value);

export const mongoOrganizationPlanDirectory: OrganizationPlanDirectory = {
  async list({ search, skip, limit, plan, billing }) {
    const filter: Record<string, unknown> = { ...CUSTOMER };
    if (search) {
      const pattern = { $regex: escapeRegex(search), $options: "i" };
      filter.$or = [{ name: pattern }, { slug: pattern }, ...(isValidOrganizationId(search) ? [{ _id: oid(search) }] : [])];
    }
    // Phase 5b. `plan.orMissing` (the free trial) also matches rows with no plan stored ($in null).
    if (plan) filter.plan = plan.orMissing ? { $in: [plan.key, null] } : plan.key;
    if (billing) Object.assign(filter, billingFilterOf(billing));
    const [docs, total] = await Promise.all([
      Organization.find(filter).select(FIELDS).sort({ name: 1, _id: 1 }).collation({ locale: "en", strength: 2 })
        .skip(skip).limit(limit).lean<Record<string, unknown>[]>(),
      Organization.countDocuments(filter),
    ]);
    return { organizations: docs.map(record), total };
  },

  async find(organizationId) {
    const doc = await Organization.findOne({ _id: oid(organizationId) }).select(FIELDS).lean<Record<string, unknown>>();
    return doc ? record(doc) : null;
  },

  async changePlan({ organizationId, expectedPlan, plan, planVersion, audit }) {
    const session = await mongoose.startSession();
    let updated: Record<string, unknown> | null = null;
    try {
      await session.withTransaction(async () => {
        // `plan: null` also matches a row with no plan field (written before plans existed).
        updated = await Organization.findOneAndUpdate(
          // Stripe owns the plan of an organization with a live subscription (phase 3a).
          { _id: oid(organizationId), ...CUSTOMER, plan: expectedPlan, "subscription.status": { $nin: [...LIVE_SUBSCRIPTION_STATUSES] } },
          { $set: { plan, planVersion } },
          { session, returnDocument: "after", runValidators: true },
        ).select(FIELDS).lean<Record<string, unknown>>();
        if (!updated) return;
        await SecurityAuditEvent.create([{
          organizationId: oid(organizationId),
          actorUserId: oid(audit.actorUserId),
          action: audit.action,
          targetType: "organization",
          targetId: organizationId,
          decision: "allowed",
          reason: audit.reason,
          correlationId: audit.correlationId,
          metadata: audit.metadata,
        }], { session });
      });
    } finally {
      await session.endSession();
    }
    return updated ? record(updated) : null;
  },

  async history(organizationId, limit) {
    const docs = await SecurityAuditEvent.find({ organizationId: oid(organizationId), action: PLAN_AUDIT.changed })
      .sort({ createdAt: -1, _id: -1 }).limit(limit).lean<Record<string, unknown>[]>();
    return docs.map((doc): PlanChangeRecord => {
      const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
      return {
        at: doc.createdAt as Date,
        actorId: doc.actorUserId ? String(doc.actorUserId) : null,
        fromPlan: text(metadata.fromPlan),
        toPlan: text(metadata.toPlan),
        note: text(metadata.note),
      };
    });
  },

  async staffNames(adminIds) {
    const ids = adminIds.filter(isValidOrganizationId);
    if (ids.length === 0) return new Map();
    const admins = await Admin.find({ _id: { $in: ids.map(oid) } }).select("name").lean();
    return new Map(admins.map((admin) => [String(admin._id), admin.name]));
  },
};
