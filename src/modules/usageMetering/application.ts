import mongoose from "mongoose";
import Organization from "../../../modal/organizationModel";
import User from "../../../modal/userModel";
import { isPlanStaff, type PlanStaff } from "../entitlements/application/manageOrganizationPlans";
import { summarizeUsage, usageWindow, UsageMeteringError, type UsageSummary } from "./domain";
import { postgresUsageRepository, type UsageRepository } from "./postgresUsageRepository";

export type MemberDirectory = {
  /** Name and email of the given members of one organization; ids outside it are left out. */
  namesOf(organizationMongoId: string, userIds: string[]): Promise<Map<string, { name: string; email: string }>>;
  exists(organizationMongoId: string): Promise<boolean>;
};

export type OrganizationUsage = Omit<UsageSummary, "byMember"> & {
  organizationId: string;
  byMember: Array<UsageSummary["byMember"][number] & { name: string | null; email: string | null }>;
};

const mongoMembers: MemberDirectory = {
  async namesOf(organizationMongoId, userIds) {
    const ids = userIds.filter((id) => mongoose.isValidObjectId(id));
    if (!ids.length) return new Map();
    const users = await User.find({ _id: { $in: ids }, organizationId: organizationMongoId })
      .select("name email")
      .lean<Array<{ _id: mongoose.Types.ObjectId; name?: string; email?: string }>>();
    return new Map(users.map((u) => [String(u._id), { name: u.name ?? "", email: u.email ?? "" }]));
  },
  async exists(organizationMongoId) {
    return Boolean(await Organization.exists({ _id: organizationMongoId }));
  },
};

/* RFPilot staff read one customer organization's AI usage: credits and runs by feature, member
   and month, and the provider cost. Staff-only, like plan management (ORG-603): the cost is
   RFPilot's own figure and is never shown to customers. Read-only; no proposal content. */
export const createOrganizationUsage = (
  repository: UsageRepository = postgresUsageRepository,
  members: MemberDirectory = mongoMembers,
) => ({
  async get(staff: PlanStaff, organizationId: unknown, query: { from?: unknown; to?: unknown }): Promise<OrganizationUsage> {
    if (!isPlanStaff(staff)) throw new UsageMeteringError("FORBIDDEN", "Only RFPilot staff can read organization usage.", 403);
    if (typeof organizationId !== "string" || !mongoose.isValidObjectId(organizationId)) {
      throw new UsageMeteringError("INVALID_ORGANIZATION_ID", "Organization id is invalid.", 400);
    }
    const { from, to } = usageWindow(query.from, query.to);
    if (!(await members.exists(organizationId))) throw new UsageMeteringError("ORGANIZATION_NOT_FOUND", "Organization not found.", 404);
    const summary = summarizeUsage({ from, to, ...(await repository.load({ organizationMongoId: organizationId, from, to })) });
    const names = await members.namesOf(organizationId, summary.byMember.flatMap((m) => (m.actorUserMongoId ? [m.actorUserMongoId] : [])));
    return {
      ...summary,
      organizationId,
      byMember: summary.byMember.map((m) => {
        const known = m.actorUserMongoId ? names.get(m.actorUserMongoId) : undefined;
        return { ...m, name: known?.name ?? null, email: known?.email ?? null };
      }),
    };
  },
});

export const organizationUsage = createOrganizationUsage();
