import { LIVE_SUBSCRIPTION_STATUSES } from "../../billing/domain/billing";
import Organization from "../../../../modal/organizationModel";
import OrganizationMembership from "../../../../modal/organizationMembershipModel";
import Team from "../../../../modal/teamModel";
import { FALLBACK_PLAN } from "../domain/planCatalog";
import type { PlanSubscribers } from "../application/managePlanCatalog";

/* Organizations on a plan, across organizations by design: only the staff catalog editor reaches
   this. Legacy holding tenants are exempt from plans and never counted or moved. Rows written
   before plans existed have no plan and are on the free trial. */

const onPlan = (planKey: string): Record<string, unknown> => ({
  kind: { $ne: "legacy_holding" },
  ...(planKey === FALLBACK_PLAN ? { $or: [{ plan: planKey }, { plan: null }] } : { plan: planKey }),
});

const unheld = { $or: [{ planVersion: null }, { planVersion: { $exists: false } }] };

export const mongoPlanSubscribers: PlanSubscribers = {
  async counts(planKey) {
    const groups = await Organization.aggregate<{ _id: number | null; organizations: number }>([
      { $match: onPlan(planKey) },
      { $group: { _id: { $ifNull: ["$planVersion", null] }, organizations: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);
    return {
      total: groups.reduce((sum, group) => sum + group.organizations, 0),
      byVersion: groups.map((group) => ({ version: group._id, organizations: group.organizations })),
    };
  },

  async over(planKey, key, limit) {
    if (key === "proposals") {
      return Organization.countDocuments({ ...onPlan(planKey), proposalsCreated: { $gt: limit } });
    }
    if (key !== "seats" && key !== "teams") return null;
    const ids = (await Organization.find(onPlan(planKey)).select("_id").lean()).map((organization) => organization._id);
    if (!ids.length) return 0;
    const grouped = key === "seats"
      ? await OrganizationMembership.aggregate<{ _id: unknown }>([
        { $match: { organizationId: { $in: ids }, status: "active" } },
        { $group: { _id: "$organizationId", count: { $sum: 1 } } },
        { $match: { count: { $gt: limit } } },
      ])
      : await Team.aggregate<{ _id: unknown }>([
        { $match: { organizationId: { $in: ids }, archived: false } },
        { $group: { _id: "$organizationId", count: { $sum: 1 } } },
        { $match: { count: { $gt: limit } } },
      ]);
    return grouped.length;
  },

  async holdUnheld(planKey, version) {
    // A row with no plan is the free trial: it gets the key too, so the version it is held on applies.
    const result = await Organization.updateMany(
      { $and: [onPlan(planKey), unheld] },
      { $set: { plan: planKey, planVersion: version } },
      { runValidators: true },
    );
    return result.modifiedCount;
  },

  // Only organizations held on another version move: one not held already follows the latest.
  // An organization paying through Stripe stays on the version it pays for (phase 3a): moving it
  // means changing its Stripe subscription, which isn't built yet.
  async moveAll(planKey, version) {
    const result = await Organization.updateMany(
      { $and: [onPlan(planKey), { planVersion: { $type: "number", $ne: version } }, { "subscription.status": { $nin: [...LIVE_SUBSCRIPTION_STATUSES] } }] },
      { $set: { planVersion: version } },
      { runValidators: true },
    );
    return result.modifiedCount;
  },
};
