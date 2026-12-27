import mongoose from "mongoose";
import User from "../../../../../modal/userModel";
import type {
  AuthAccountRepository,
  SafeAuthUser,
} from "../../domain/ports/authAccountPorts";
import { linkedProvidersOf, passwordSetOf, type PasswordSignInFacts } from "../../domain/linkedProviders";
import { requireDefaultOrganizationId } from "./defaultOrganization";
import { createCustomerWithOrganization } from "./customerOrganization";
import OrganizationMembership from "../../../../../modal/organizationMembershipModel";
import { legacyRoleToMembershipRoles } from "../../../identity/application/membershipMigration";

const toSafeUser = (user: {
  _id: unknown;
  organizationId?: unknown;
  name: string;
  email: string;
  role?: string;
  phone?: string;
  company?: string;
  avatar?: string;
  createdAt?: Date;
}): SafeAuthUser => ({
  id: String(user._id),
  organizationId: user.organizationId ? String(user.organizationId) : undefined,
  name: user.name,
  email: user.email,
  role: String(user.role ?? "customer"),
  phone: user.phone,
  company: user.company,
  avatar: user.avatar,
  createdAt: user.createdAt,
});

export const mongoAuthAccountRepository: AuthAccountRepository = {
  async emailExists(email) {
    return Boolean(await User.exists({ email }));
  },
  // A new customer becomes the Owner of a new organization of their own (ORG-106).
  async createCustomer(input) {
    const user = await createCustomerWithOrganization({
      name: input.name,
      email: input.email,
      phone: input.phone,
      company: input.company,
      password: input.passwordHash,
      hasPassword: true,
    });
    return toSafeUser(user);
  },
  async replacePassword(email, passwordHash) {
    const result = await User.updateOne(
      { email },
      { $set: { password: passwordHash, hasPassword: true, updatedAt: new Date() } },
      { runValidators: true },
    );
    return result.matchedCount > 0;
  },
  async findCredentials(email) {
    const user = await User.findOne({ email }).select("+password").lean();
    if (!user?.password) return null;
    return {
      user: toSafeUser(user),
      passwordHash: user.password,
      isBlocked: Boolean(user.isBlocked),
      passwordSet: passwordSetOf(user.hasPassword),
      linkedProviders: linkedProvidersOf(user),
    };
  },
  async findSafeById(id) {
    const user = await User.findById(id).select("-password").lean();
    return user ? toSafeUser(user) : null;
  },
  async createAdmin(input) {
    const organizationId = await requireDefaultOrganizationId();
    const now = new Date();
    const user = await User.findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId() },
      {
        $setOnInsert: {
          name: input.name,
          organizationId,
          email: input.email,
          phone: input.phone,
          password: input.passwordHash,
          hasPassword: true,
          role: "admin",
          isBlocked: false,
        },
      },
      { upsert: true, returnDocument: "after", runValidators: true, setDefaultsOnInsert: true },
    ).select("-password").lean();
    if (!user) throw new Error("Admin account was not created");
    await OrganizationMembership.updateOne(
      { organizationId, userId: user._id },
      { $setOnInsert: { roles: legacyRoleToMembershipRoles("admin"), status: "active", version: 1, activatedAt: now } },
      { upsert: true },
    );
    return toSafeUser(user);
  },
};

/* For the sign-in page's email step: whether the account chose a password and which providers
   it is linked to. Reads no password hash. null when there is no customer account. */
export const findPasswordSignInFacts = async (email: string): Promise<PasswordSignInFacts | null> => {
  const user = await User.findOne({ email, role: "customer" })
    .select("hasPassword googleId federatedIdentities.provider")
    .lean<{ hasPassword?: boolean; googleId?: string; federatedIdentities?: Array<{ provider?: string }> } | null>();
  return user ? { passwordSet: passwordSetOf(user.hasPassword), providers: linkedProvidersOf(user) } : null;
};
