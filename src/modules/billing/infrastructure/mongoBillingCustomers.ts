import mongoose from "mongoose";
import Organization from "../../../../modal/organizationModel";

/* Phase 5c. The Stripe customer id and plan version of one active customer organization, for the
   staff Usage and billing tab (a staff-only route; the query names the organization it reads).
   Legacy holding tenants have no billing and answer null, as a missing organization does. */
export const mongoBillingCustomers = {
  async of(organizationId: string): Promise<{ customerId: string | null; planVersion: number | null } | null> {
    if (!mongoose.isValidObjectId(organizationId)) return null;
    const doc = await Organization.findOne({ _id: new mongoose.Types.ObjectId(organizationId), status: "active", kind: { $ne: "legacy_holding" } })
      .select("stripeCustomerId planVersion")
      .lean<{ stripeCustomerId?: unknown; planVersion?: unknown }>();
    if (!doc) return null;
    return {
      customerId: typeof doc.stripeCustomerId === "string" && /^cus_[A-Za-z0-9]{1,250}$/.test(doc.stripeCustomerId) ? doc.stripeCustomerId : null,
      planVersion: typeof doc.planVersion === "number" ? doc.planVersion : null,
    };
  },
};
