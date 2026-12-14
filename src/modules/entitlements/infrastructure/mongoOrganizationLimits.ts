import mongoose, { type ClientSession } from "mongoose";
import Organization from "../../../../modal/organizationModel";
import OrganizationMembership from "../../../../modal/organizationMembershipModel";
import Team from "../../../../modal/teamModel";
import { PlanLimitReachedError, isPlanExempt, planIdOf, planOf } from "../domain/plans";
import { limitVerdict, modeOf, type LimitEvent } from "../domain/limits";
import { loadOrganizationPlanState } from "./mongoOrganizationEntitlements";
import { planCatalog } from "./postgresPlanCatalog";

/* The seat and team checks (subscriptions phase 2c). Each runs inside the transaction that adds the
   seat or the team. It first writes the organization's own document (limitSerial), so two
   transactions adding to the same organization conflict: one waits or retries and counts again,
   and two can't both take the last seat. Seats are active memberships; teams are teams not archived.
   Members and teams an organization already has are never taken away by a lower limit (D2): only
   adding one more is checked.

   Answers what a report_only check would have refused, to record once the transaction commits, or
   null. A refusal (enforce) throws PlanLimitReachedError carrying the event to record. */

export type CountedLimit = "seats" | "teams";

const count = (key: CountedLimit, organizationId: mongoose.Types.ObjectId, session: ClientSession, exceptUserId?: string) =>
  key === "seats"
    ? OrganizationMembership.countDocuments({
      organizationId,
      status: "active",
      ...(exceptUserId && mongoose.isValidObjectId(exceptUserId) ? { userId: { $ne: new mongoose.Types.ObjectId(exceptUserId) } } : {}),
    }).session(session)
    : Team.countDocuments({ organizationId, archived: { $ne: true } }).session(session);

export const checkOrganizationLimit = async (input: {
  organizationId: string;
  key: CountedLimit;
  session: ClientSession;
  /** The member being added or reactivated: not counted as already holding a seat. */
  exceptUserId?: string;
  memberUserMongoId?: string | null;
}): Promise<LimitEvent | null> => {
  if (!mongoose.isValidObjectId(input.organizationId)) return null;
  const organizationId = new mongoose.Types.ObjectId(input.organizationId);
  await Organization.updateOne({ _id: organizationId }, { $inc: { limitSerial: 1 } }, { session: input.session, timestamps: false });
  const organization = await loadOrganizationPlanState(input.organizationId, input.session);
  if (!organization || isPlanExempt(organization)) return null;
  const catalog = await planCatalog();
  const plan = planOf(organization, catalog);
  const used = await count(input.key, organizationId, input.session, input.exceptUserId);
  const verdict = limitVerdict(plan, input.key, used, 1);
  if (!verdict.over) return null;
  const enforced = modeOf(catalog.enforcement, input.key) === "enforce";
  const event: LimitEvent = {
    organizationMongoId: input.organizationId,
    gate: input.key,
    enforced,
    planKey: planIdOf(organization, catalog),
    planVersion: plan.version,
    used,
    allowed: verdict.allowed,
    period: "lifetime",
    memberUserMongoId: input.memberUserMongoId ?? null,
  };
  if (!enforced) return event;
  const error = new PlanLimitReachedError(event.planKey, verdict.allowed ?? 0, used, input.key, "lifetime");
  error.event = event;
  throw error;
};
