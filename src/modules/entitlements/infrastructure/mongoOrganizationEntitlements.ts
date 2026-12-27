import mongoose, { type ClientSession } from "mongoose";
import Organization from "../../../../modal/organizationModel";
import {
  PlanLimitReachedError,
  isPlanExempt,
  planIdOf,
  planOf,
  proposalLimitOf,
  proposalsUsedOf,
  resolveCatalog,
  type CatalogSource,
  type OrganizationPlanState,
} from "../domain/plans";
import { FALLBACK_PLAN, type CatalogPlan, type PlanCatalog } from "../domain/planCatalog";
import { allowancePeriodOf, limitVerdict, modeOf, periodKey, type LimitEvent } from "../domain/limits";
import { planCatalog } from "./postgresPlanCatalog";

const PLAN_FIELDS = "kind plan planVersion proposalsCreated proposalPeriod";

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

// This month's count as stored: the stored count when it is for `period`, else 0 (a new month).
const periodCount = (period: string) =>
  ({ $cond: [{ $eq: ["$proposalPeriod.key", { $literal: period }] }, { $ifNull: ["$proposalPeriod.count", 0] }, 0] });

// One clause per way an organization may create another proposal: exempt, or under the proposal
// limit of the plan version it is on (none for an unlimited one), as the plan catalog says. A
// lifetime allowance counts every proposal ever created and is always enforced (ORG-601). A monthly
// allowance counts this month's (UTC) and is enforced only while the proposals check is on enforce
// (phase 2c); in report_only it adds no condition. Rows written before plans existed have no plan or
// counter, so an absent plan is the free trial and an absent counter is zero; an organization not
// held on a known version has its plan's latest.
export const slotAvailable = (catalog: PlanCatalog, at: Date = new Date()): Record<string, unknown> => {
  const period = periodKey(at);
  const enforceMonthly = modeOf(catalog.enforcement, "proposals") === "enforce";
  const under = (plan: Pick<CatalogPlan, "allowancePeriod" | "limits">) => {
    const limit = plan.limits.proposals;
    if (limit === null) return {};
    if (plan.allowancePeriod === "monthly") return enforceMonthly ? { $expr: { $lt: [periodCount(period), limit] } } : {};
    return { $expr: { $lt: [{ $ifNull: ["$proposalsCreated", 0] }, limit] } };
  };
  const plans = [...catalog.plans.values()];
  const clauses: Record<string, unknown>[] = [{ kind: "legacy_holding" }];
  for (const plan of plans) {
    const versions = [...(catalog.versions?.get(plan.key)?.values() ?? [])];
    for (const version of versions) {
      clauses.push({ plan: plan.key, planVersion: version.version, ...under(version) });
    }
    clauses.push({ plan: plan.key, planVersion: { $nin: versions.map((version) => version.version) }, ...under(plan) });
  }
  // Absent or unrecognized plan values are held to the free trial; no free trial allows nothing.
  const fallback = catalog.plans.get(FALLBACK_PLAN);
  clauses.push({
    plan: { $nin: plans.map((plan) => plan.key) },
    ...(fallback ? under(fallback) : { $expr: { $lt: [{ $ifNull: ["$proposalsCreated", 0] }, 0] } }),
  });
  return { $or: clauses };
};

/* Takes one proposal slot: a single conditional update, so two creates racing for the last slot
   can't both pass. It counts the proposal twice: in the lifetime counter, which is never
   decremented, and in this month's counter (a new month starts it at 1). Run it inside the
   transaction that inserts the proposal; a failed insert then rolls both counts back, and a
   successful one can never be uncounted, so deleting a proposal doesn't free a slot.

   Answers what a report_only monthly check would have refused (to record after the transaction
   commits), or null. A refusal throws PlanLimitReachedError carrying the event to record. */
export const claimProposalSlot = async (
  organizationId: string,
  session: ClientSession,
  source?: CatalogSource,
  at: Date = new Date(),
): Promise<LimitEvent | null> => {
  const catalog = source ? resolveCatalog(source) : await planCatalog();
  const period = periodKey(at);
  const claimed = await Organization.findOneAndUpdate(
    { _id: organizationId, status: "active", ...slotAvailable(catalog, at) },
    [{
      $set: {
        proposalsCreated: { $add: [{ $ifNull: ["$proposalsCreated", 0] }, 1] },
        proposalPeriod: { key: { $literal: period }, count: { $add: [periodCount(period), 1] } },
      },
    }],
    { session, returnDocument: "after", timestamps: false, updatePipeline: true },
  ).select(PLAN_FIELDS).lean<OrganizationPlanState | null>();
  if (claimed) {
    if (isPlanExempt(claimed)) return null;
    const plan = planOf(claimed, catalog);
    const verdict = limitVerdict(plan, "proposals", proposalsUsedOf(claimed, catalog, at) - 1, 1);
    if (plan.allowancePeriod !== "monthly" || !verdict.over) return null;
    return eventOf(organizationId, claimed, catalog, at, false);
  }
  const organization = await loadOrganizationPlanState(organizationId, session);
  if (!organization) throw new Error("Organization is inactive or unavailable");
  const plan = planOf(organization, catalog);
  const error = new PlanLimitReachedError(
    planIdOf(organization, catalog),
    proposalLimitOf(organization, catalog) ?? 0,
    proposalsUsedOf(organization, catalog, at),
    "proposals",
    allowancePeriodOf(plan, at),
  );
  error.event = eventOf(organizationId, organization, catalog, at, true);
  throw error;
};

const eventOf = (
  organizationId: string,
  organization: OrganizationPlanState,
  catalog: PlanCatalog,
  at: Date,
  enforced: boolean,
): LimitEvent => {
  const plan = planOf(organization, catalog);
  return {
    organizationMongoId: organizationId,
    gate: "proposals",
    enforced,
    planKey: planIdOf(organization, catalog),
    planVersion: plan.version,
    used: proposalsUsedOf(organization, catalog, at),
    allowed: plan.limits.proposals,
    period: allowancePeriodOf(plan, at),
    memberUserMongoId: null,
  };
};
