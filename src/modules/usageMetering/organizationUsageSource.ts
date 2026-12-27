import mongoose from "mongoose";
import OrganizationMembership from "../../../modal/organizationMembershipModel";
import User from "../../../modal/userModel";
import { withOrganizationTenant } from "./usageLedger";
import type { UsageReportSource, UsageEventRow } from "./organizationUsageReport";

/* Phase 4b reads, for the caller's own organization only (its id comes from the session).
   Usage events: under the organization's tenant (RLS), grouped in Postgres. Names: only people with
   a membership of this organization, whatever its status now, so an id in the record never names
   someone from elsewhere. */
export const organizationUsageSource: UsageReportSource = {
  async rows(organizationMongoId, fromMonth, toMonth) {
    try {
      return await withOrganizationTenant(organizationMongoId, async (c, organizationId) => {
        const result = await c.query<{ month: string; member: string | null; event_type: UsageEventRow["eventType"]; feature: UsageEventRow["feature"]; events: string; credits: string }>(
          `SELECT to_char(period_start,'YYYY-MM') AS month, member_external_user_id AS member, event_type, feature,
                  count(*)::bigint AS events, coalesce(sum(credits),0)::bigint AS credits
             FROM rfpilot.usage_events
            WHERE organization_id = $1 AND period_start >= $2::date AND period_start < $3::date
            GROUP BY 1, 2, 3, 4`,
          [organizationId, `${fromMonth}-01`, `${toMonth}-01`],
        );
        return result.rows.map((row) => ({
          month: row.month,
          memberUserMongoId: row.member,
          eventType: row.event_type,
          feature: row.feature,
          events: Number(row.events),
          credits: Number(row.credits),
        }));
      });
    } catch (error) {
      // No Postgres record of the organization yet: nothing used.
      if ((error as { code?: unknown })?.code === "ORGANIZATION_NOT_READY") return [];
      throw error;
    }
  },

  async members(organizationMongoId, userIds) {
    if (!mongoose.isValidObjectId(organizationMongoId)) return new Map();
    const organizationId = new mongoose.Types.ObjectId(organizationMongoId);
    const ids = userIds.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
    const memberships = await OrganizationMembership.find({
      organizationId,
      $or: [{ status: "active" }, ...(ids.length ? [{ userId: { $in: ids } }] : [])],
    })
      .select("userId status")
      .lean<Array<{ userId: mongoose.Types.ObjectId; status: string }>>();
    const users = await User.find({ _id: { $in: memberships.map((m) => m.userId) } })
      .select("name email")
      .lean<Array<{ _id: mongoose.Types.ObjectId; name?: string; email?: string }>>();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const people = new Map<string, { name: string; email: string; active: boolean }>();
    for (const membership of memberships) {
      const id = String(membership.userId);
      const user = byId.get(id);
      // Former: removed from the organization. A suspended or invited member still belongs to it.
      const active = membership.status !== "removed";
      const known = people.get(id);
      people.set(id, { name: user?.name ?? "", email: user?.email ?? "", active: active || Boolean(known?.active) });
    }
    return people;
  },
};
