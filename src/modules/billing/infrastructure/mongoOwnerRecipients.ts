import mongoose from "mongoose";
import Organization from "../../../../modal/organizationModel";
import OrganizationMembership from "../../../../modal/organizationMembershipModel";
import User from "../../../../modal/userModel";
import type { OwnerRecipients } from "../application/ownerNotices";

/* Phase 4d. The Owner emails go to the organization's active Owners whose account isn't blocked,
   read when the email is sent (a new Owner after a transfer gets the next one). */

const oid = (value: string) => new mongoose.Types.ObjectId(value);

export const mongoOwnerRecipients: OwnerRecipients = {
  async of(organizationId) {
    if (!mongoose.isValidObjectId(organizationId)) return null;
    const organization = await Organization.findOne({ _id: oid(organizationId), status: "active" })
      .select("name").lean<{ name?: string }>();
    if (!organization) return null;
    const memberships = await OrganizationMembership.find({ organizationId: oid(organizationId), status: "active", roles: "owner" })
      .select("userId").lean<Array<{ userId: mongoose.Types.ObjectId }>>();
    const users = memberships.length === 0 ? [] : await User.find({ _id: { $in: memberships.map((m) => m.userId) }, isBlocked: { $ne: true } })
      .select("name email").lean<Array<{ name?: string; email?: string }>>();
    return {
      organizationName: String(organization.name ?? ""),
      owners: users
        .filter((user): user is { name?: string; email: string } => typeof user.email === "string" && /^\S+@\S+\.\S+$/.test(user.email))
        .map((user) => ({ email: user.email, name: typeof user.name === "string" && user.name.trim() ? user.name.trim() : null })),
    };
  },
};

/** organization-block: the given organizations (blocked ones) are left out in the query, so they
    never take a place in a batch. */
const except = (organizationIds: readonly string[]) => {
  const ids = organizationIds.filter((id) => mongoose.isValidObjectId(id)).map(oid);
  return ids.length ? { $nor: [{ _id: { $in: ids } }] } : {};
};

/** Active customer organizations, in id order: the hourly usage check's list. Staff-held legacy
    organizations have no plan limits and are left out. */
export const activeCustomerOrganizations = async (afterId: string | null, limit: number, exceptOrganizationIds: readonly string[]): Promise<string[]> => {
  // scope-exempt: the hourly Owner email check walks every organization, except blocked ones.
  const filter: Record<string, unknown> = { status: "active", kind: { $ne: "legacy_holding" }, ...except(exceptOrganizationIds) };
  if (afterId) filter._id = { $gt: oid(afterId) };
  const docs = await Organization.find(filter).select("_id").sort({ _id: 1 }).limit(limit).lean<Array<{ _id: mongoose.Types.ObjectId }>>();
  return docs.map((doc) => String(doc._id));
};
