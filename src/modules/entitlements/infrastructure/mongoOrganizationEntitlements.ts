import mongoose, { type ClientSession } from "mongoose";
import Organization from "../../../../modal/organizationModel";
import {
  PlanLimitReachedError,
  planIdOf,
  proposalLimitOf,
  resolveCatalog,
  type CatalogSource,
  type OrganizationPlanState,
} from "../domain/plans";
import { FALLBACK_PLAN, type PlanCatalog } from "../domain/planCatalog";
import { planCatalog } from "./postgresPlanCatalog";

const PLAN_FIELDS = "kind plan planVersion proposalsCreated";

/* The organization is always the caller's own (the session's organization, or the tenant a
   trusted job runs under); nothing here takes an organization id from a request. */
export const loadOrganizationPlanState = async (
  organizationId: string,
  session?: ClientSession,
): Promise<OrganizationPlanState | null> => {
  if (!mongoose.isValidObjectId(organizationId)) return null;
  return Organization.findOne({ _id: organizationId, status: "active" })
    .select(PLAN_FIELDS)
    .session(session ?? null)
    .lean<OrganizationPlanState | null>();
};

// One clause per way an organization may create another RFP: exempt, or under the proposal limit
// of the plan version it is on (none for an unlimited one), as the plan catalog says. Rows written
// before plans existed have no plan or counter, so an absent plan is the free trial and an absent
// counter is zero; an organization not held on a known version has its plan's latest.
export const slotAvailable = (catalog: PlanCatalog): Record<string, unknown> => {
  const underLimit = (limit: number | null) =>
    limit === null ? {} : { $expr: { $lt: [{ $ifNull: ["$proposalsCreated", 0] }, limit] } };
  const plans = [...catalog.plans.values()];
  const clauses: Record<string, unknown>[] = [{ kind: "legacy_holding" }];
  for (const plan of plans) {
    const versions = [...(catalog.versions?.get(plan.key)?.values() ?? [])];
    for (const version of versions) {
      clauses.push({ plan: plan.key, planVersion: version.version, ...underLimit(version.limits.proposals) });
    }
    clauses.push({ plan: plan.key, planVersion: { $nin: versions.map((version) => version.version) }, ...underLimit(plan.limits.proposals) });
  }
  // Absent or unrecognized plan values are held to the free trial; no free trial allows nothing.
  const fallback = catalog.plans.get(FALLBACK_PLAN);
  clauses.push({ plan: { $nin: plans.map((plan) => plan.key) }, ...underLimit(fallback ? fallback.limits.proposals : 0) });
  return { $or: clauses };
};

/* Takes one RFP slot: a single conditional increment, so two creates racing for the last slot
   can't both pass. Run it inside the transaction that inserts the RFP; a failed insert then
   rolls the count back, and a successful one can never be uncounted. The counter is never
   decremented anywhere, so deleting an RFP doesn't free a slot. */
export const claimProposalSlot = async (
  organizationId: string,
  session: ClientSession,
  source?: CatalogSource,
): Promise<void> => {
  const catalog = source ? resolveCatalog(source) : await planCatalog();
  const claimed = await Organization.findOneAndUpdate(
    { _id: organizationId, status: "active", ...slotAvailable(catalog) },
    { $inc: { proposalsCreated: 1 } },
    { session, new: true, timestamps: false },
  ).select("_id").lean();
  if (claimed) return;
  const organization = await loadOrganizationPlanState(organizationId, session);
  if (!organization) throw new Error("Organization is inactive or unavailable");
  throw new PlanLimitReachedError(
    planIdOf(organization, catalog),
    proposalLimitOf(organization, catalog) ?? 0,
    Math.max(0, Math.floor(organization.proposalsCreated ?? 0)),
  );
};
