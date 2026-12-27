import { isPlanStaff, type PlanStaff } from "../../entitlements/application/manageOrganizationPlans";
import type { MemberUsageSummary } from "../../usageMetering/application";
import type { UsageTotals } from "../../usageMetering/domain";
import { STAFF_MEMBER_AUDIT, STAFF_MEMBER_USAGE_AUDIT, StaffAccessError, StaffMemberError, unmanageableStanding, type StaffMemberDirectory } from "../domain";
import { staffMemberView, type StaffContentAudit } from "./readOrganizationContent";

/* The staff read of ONE member of a customer organization, and the request helpers the staff
   routes share (the staff team read and the organization block use them).

   Staff do not change a customer organization's members (owner decision, 2026-11-24;
   docs/DECISIONS.md). The role change, deactivation, reactivation, proposal reassignment and
   ownership transfer that were here from 2026-11-18 are removed: this service reads and nothing
   else, and it is given no store that can write.

   Tenant scope: the organization is the one in the path and nothing else. The read names it
   together with the member's user id, so a member that belongs to another organization is "not
   found". RFPilot's own organization and a legacy holding tenant are refused
   (409 ORGANIZATION_NOT_MANAGEABLE).

   Audit: after the staff check, every request leaves exactly ONE event, in the STAFF organization
   (`organizationId: staff.organizationId`), under `platform.organization_member.read`:
   `allowed` for a read that returned the member, `denied` for a refusal. Nothing is written to
   the customer organization's audit trail. */

const ID = /^[a-f0-9]{24}$/;
export const STAFF_REASON_MIN = 10;
export const STAFF_REASON_MAX = 500;

type Dependencies = {
  directory: StaffMemberDirectory;
  audit: StaffContentAudit;
  /** Phase 5d: one member's AI usage and proposals created, for the member usage read. */
  usage?: {
    summarize(organizationId: string, userId: string, window: { from: Date; to: Date }): Promise<MemberUsageSummary>;
    proposalsByMonth(organizationId: string, userId: string, from: Date, to: Date): Promise<Map<string, number>>;
  };
  now?: () => Date;
};

/** Twelve UTC months, this one included. */
export const MEMBER_USAGE_MONTHS = 12;

export type StaffMemberUsage = {
  organizationId: string;
  member: { userId: string; name: string | null; status: string };
  from: string;
  to: string;
  /** Every month of the window, oldest first, zeros included. */
  months: Array<{ month: string } & UsageTotals & { proposalsCreated: number }>;
  byFeature: MemberUsageSummary["byFeature"];
  total: UsageTotals & { proposalsCreated: number };
  unpricedModels: string[];
  unratedRuns: number;
};

const monthKey = (date: Date) => date.toISOString().slice(0, 7);
const zero = (): UsageTotals => ({ runs: 0, credits: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 });

type Attempt = {
  staff: PlanStaff;
  action: string;
  /** As the caller typed them: validated before they are used in a query. */
  organizationId: string;
  memberUserId: string;
};

// What a caller typed in a path or body, cut to an id's length before it is stored.
export const asTyped = (value: unknown) => (typeof value === "string" ? value.slice(0, 64) : "");

export const refused = (status: number, code: string, message: string, details?: Record<string, unknown>) => new StaffMemberError(code, message, status, details);
export const memberNotFound = () => refused(404, "MEMBER_NOT_FOUND", "Member not found.");

// The reason a staff write carries (today: blocking and reactivating an organization).
export const parseReason = (value: unknown): string => {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length < STAFF_REASON_MIN || reason.length > STAFF_REASON_MAX) {
    const message = `Give a reason of ${STAFF_REASON_MIN} to ${STAFF_REASON_MAX} characters.`;
    throw refused(400, "INVALID_REASON", message, { fields: { reason: message } });
  }
  return reason;
};

export const createStaffMemberManagement = (dependencies: Dependencies) => {
  const { directory, audit } = dependencies;

  const assertStaff = (staff: PlanStaff) => {
    if (!isPlanStaff(staff)) throw new StaffAccessError("STAFF_ACCESS_FORBIDDEN", "Only RFPilot staff can do that.", 403);
    if (!staff.adminId || !staff.organizationId) throw new StaffAccessError("AUTHENTICATION_REQUIRED", "Authentication required.", 401);
  };

  // Every event of this service. Its organization is always the staff member's own; the
  // customer organization and the member appear only as the target and in the metadata.
  const eventOf = (attempt: Attempt, reason: string, metadata: Record<string, unknown>) => ({
    organizationId: attempt.staff.organizationId,
    actorUserId: attempt.staff.adminId,
    action: attempt.action,
    targetType: "organization_membership",
    targetId: attempt.memberUserId,
    reason,
    correlationId: attempt.staff.correlationId,
    metadata: {
      agentAccountType: "admin",
      organizationId: attempt.organizationId,
      memberUserId: attempt.memberUserId,
      ...metadata,
    },
  });

  // A read that returned the member. Awaited before anything is returned: if it can't be written
  // the request fails.
  const recordAllowed = (attempt: Attempt, reason: string, metadata: Record<string, unknown>) =>
    audit.append({ ...eventOf(attempt, reason, metadata), decision: "allowed" });

  // A refusal: nothing was read, so the answer is returned whether or not this can be written.
  const recordDenied = async (attempt: Attempt, error: StaffMemberError) => {
    try {
      const { targetId, ...event } = eventOf(attempt, error.code.toLowerCase(), error.status === 400 ? {} : { ...error.details });
      await audit.append({ ...event, ...(ID.test(targetId) ? { targetId } : {}), decision: "denied" });
    } catch (failure) {
      console.error("Staff member management error: a refused request could not be recorded:", failure instanceof Error ? failure.message : failure);
    }
  };

  const attempt = async <T>(
    staff: PlanStaff,
    action: string,
    where: { organizationId: unknown; memberUserId: unknown },
    work: (attempt: Attempt) => Promise<T>,
  ): Promise<T> => {
    assertStaff(staff);
    const current: Attempt = { staff, action, organizationId: asTyped(where.organizationId), memberUserId: asTyped(where.memberUserId) };
    try {
      return await work(current);
    } catch (error) {
      if (error instanceof StaffMemberError) await recordDenied(current, error);
      throw error;
    }
  };

  // Ids first: nothing is looked up for a malformed one.
  const validate = (current: Attempt) => {
    if (!ID.test(current.organizationId)) throw refused(400, "INVALID_ORGANIZATION_ID", "That is not an organization id.");
    if (!ID.test(current.memberUserId)) throw refused(400, "INVALID_MEMBER_ID", "That is not a member id.");
  };

  // The organization in the path: it must exist, be a customer organization, and not be RFPilot's.
  const organizationOf = async (current: Attempt): Promise<string> => {
    const organization = await directory.organization(current.organizationId);
    if (!organization) throw refused(404, "ORGANIZATION_NOT_FOUND", "Organization not found.");
    // One rule for the member read, the team read and the organization block (domain.ts).
    const standing = unmanageableStanding(organization, current.staff.organizationId);
    if (standing === "platform") {
      throw refused(409, "ORGANIZATION_NOT_MANAGEABLE", "Members of RFPilot's own organization can't be managed here.", { standing });
    }
    if (standing) {
      throw refused(409, "ORGANIZATION_NOT_MANAGEABLE", "This organization is awaiting placement. Its members can't be managed yet.", { standing });
    }
    return organization.id;
  };

  return {
    /** One member, with the membership's version (which the members list does not carry). */
    member: (staff: PlanStaff, organizationId: string, userId: string) =>
      attempt(staff, STAFF_MEMBER_AUDIT.read, { organizationId, memberUserId: userId }, async (current) => {
        validate(current);
        const organization = await organizationOf(current);
        const found = await directory.member(organization, current.memberUserId);
        if (!found) throw memberNotFound();
        await recordAllowed(current, "member", { resource: "member" });
        return { organizationId: organization, member: staffMemberView(found.member), version: found.version };
      }),

    /* Phase 5d: one member's credits, AI runs, provider cost and proposals created per month over
       the last twelve months. Counts and totals only, no proposal content and no email. Same
       checks and the same kind of staff-side event as the member read. */
    memberUsage: (staff: PlanStaff, organizationId: string, userId: string): Promise<StaffMemberUsage> =>
      attempt(staff, STAFF_MEMBER_USAGE_AUDIT.read, { organizationId, memberUserId: userId }, async (current) => {
        const usage = dependencies.usage;
        if (!usage) throw new StaffAccessError("MEMBER_USAGE_UNAVAILABLE", "Member usage is not available.", 503);
        validate(current);
        const organization = await organizationOf(current);
        const found = await directory.member(organization, current.memberUserId);
        if (!found) throw memberNotFound();
        const now = dependencies.now?.() ?? new Date();
        const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MEMBER_USAGE_MONTHS - 1), 1));
        const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        const [summary, proposals] = await Promise.all([
          usage.summarize(organization, current.memberUserId, { from, to }),
          usage.proposalsByMonth(organization, current.memberUserId, from, to),
        ]);
        const byMonth = new Map(summary.byMonth.map(({ month, ...totals }) => [month, totals]));
        const months = Array.from({ length: MEMBER_USAGE_MONTHS }, (_, index) => {
          const month = monthKey(new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + index, 1)));
          return { month, ...(byMonth.get(month) ?? zero()), proposalsCreated: proposals.get(month) ?? 0 };
        });
        await recordAllowed(current, "member_usage", { resource: "member_usage" });
        return {
          organizationId: organization,
          member: { userId: found.member.userId, name: found.member.name, status: found.member.status },
          from: from.toISOString(),
          to: to.toISOString(),
          months,
          byFeature: summary.byFeature,
          total: { ...summary.total, proposalsCreated: months.reduce((sum, row) => sum + row.proposalsCreated, 0) },
          unpricedModels: summary.unpricedModels,
          unratedRuns: summary.unratedRuns,
        };
      }),
  };
};

export type StaffMemberManagement = ReturnType<typeof createStaffMemberManagement>;
