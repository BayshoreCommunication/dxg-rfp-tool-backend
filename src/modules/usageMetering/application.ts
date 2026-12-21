import mongoose from "mongoose";
import Organization from "../../../modal/organizationModel";
import User from "../../../modal/userModel";
import OrganizationMembership from "../../../modal/organizationMembershipModel";
import { isPlanStaff, type PlanStaff } from "../entitlements/application/manageOrganizationPlans";
import { costFor, summarizeUsage, usageWindow, UsageMeteringError, type UsageSummary } from "./domain";
import { postgresUsageRepository, type UsageRepository } from "./postgresUsageRepository";
import type { UsageBalance } from "./usageLedger";

export type MemberDirectory = {
  /** Name and email of the given members of one organization; ids outside it are left out. */
  namesOf(organizationMongoId: string, userIds: string[]): Promise<Map<string, { name: string; email: string }>>;
  exists(organizationMongoId: string): Promise<boolean>;
  /** Members who hold a seat now: active memberships. */
  activeSeats(organizationMongoId: string): Promise<number>;
};

export type OrganizationUsage = Omit<UsageSummary, "byMember"> & {
  organizationId: string;
  byMember: Array<UsageSummary["byMember"][number] & { name: string | null; email: string | null }>;
  /** Recorded totals per month in the window: what plan limits and billing will read. */
  balances: UsageBalance[];
  /** The organization right now, whatever the window. */
  current: { reservedCredits: number; activeSeats: number };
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
  async activeSeats(organizationMongoId) {
    return OrganizationMembership.countDocuments({ organizationId: organizationMongoId, status: "active" });
  },
};

const MAX_ADJUSTMENT = 1_000_000;
const KEY = /^[A-Za-z0-9_-]{8,100}$/;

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
    const { balances, reservedCredits, ...usage } = await repository.load({ organizationMongoId: organizationId, from, to });
    const summary = summarizeUsage({ from, to, ...usage });
    const names = await members.namesOf(organizationId, summary.byMember.flatMap((m) => (m.actorUserMongoId ? [m.actorUserMongoId] : [])));
    return {
      ...summary,
      organizationId,
      byMember: summary.byMember.map((m) => {
        const known = m.actorUserMongoId ? names.get(m.actorUserMongoId) : undefined;
        return { ...m, name: known?.name ?? null, email: known?.email ?? null };
      }),
      balances,
      current: { reservedCredits, activeSeats: await members.activeSeats(organizationId) },
    };
  },

  /* A staff correction to an organization's credits for the current month: positive gives credits
     back, negative takes them. The usage event is the record of it (who, why, when, how many) and
     can't be edited; a mistake is undone by another adjustment. */
  async adjust(
    staff: PlanStaff,
    organizationId: unknown,
    input: { credits?: unknown; note?: unknown; idempotencyKey?: unknown },
    now: Date = new Date(),
  ): Promise<{ recorded: boolean; credits: number; period: string }> {
    if (!isPlanStaff(staff) || !/^[0-9a-f]{24}$/.test(staff.adminId)) {
      throw new UsageMeteringError("FORBIDDEN", "Only RFPilot staff can adjust organization credits.", 403);
    }
    if (typeof organizationId !== "string" || !mongoose.isValidObjectId(organizationId)) {
      throw new UsageMeteringError("INVALID_ORGANIZATION_ID", "Organization id is invalid.", 400);
    }
    const credits = input.credits;
    if (typeof credits !== "number" || !Number.isInteger(credits) || credits === 0 || Math.abs(credits) > MAX_ADJUSTMENT) {
      throw new UsageMeteringError("INVALID_ADJUSTMENT", `Credits must be a whole number other than 0, at most ${MAX_ADJUSTMENT.toLocaleString("en-US")} either way.`, 400);
    }
    const note = typeof input.note === "string" ? input.note.trim() : "";
    if (note.length < 3 || note.length > 500) {
      throw new UsageMeteringError("INVALID_ADJUSTMENT_NOTE", "Give a reason of 3 to 500 characters.", 400);
    }
    if (typeof input.idempotencyKey !== "string" || !KEY.test(input.idempotencyKey)) {
      throw new UsageMeteringError("INVALID_IDEMPOTENCY_KEY", "idempotencyKey must be 8 to 100 letters, digits, - or _.", 400);
    }
    if (!(await members.exists(organizationId))) throw new UsageMeteringError("ORGANIZATION_NOT_FOUND", "Organization not found.", 404);
    const recorded = await repository.adjust({
      organizationMongoId: organizationId,
      credits,
      note,
      staffUserMongoId: staff.adminId,
      idempotencyKey: input.idempotencyKey,
      at: now,
    });
    return { recorded, credits, period: now.toISOString().slice(0, 7) };
  },
});

export const organizationUsage = createOrganizationUsage();

/* Subscriptions phase 5d: ONE member's AI usage in one organization, for the staff member usage
   page. The organization's runs in the window are loaded (the query names the organization) and
   only the member's are summarized, so nothing of another member or organization is counted.
   No access check here: the staff member service calls it after its own checks. */
export type MemberUsageSummary = Omit<UsageSummary, "byMember">;
export const createMemberUsage = (repository: UsageRepository = postgresUsageRepository) => ({
  async summarize(organizationMongoId: string, userMongoId: string, window: { from: Date; to: Date }): Promise<MemberUsageSummary> {
    const { runs, rules, prices } = await repository.load({ organizationMongoId, from: window.from, to: window.to });
    const summary = summarizeUsage({
      from: window.from,
      to: window.to,
      runs: runs.filter((run) => run.actorUserMongoId === userMongoId),
      rules,
      prices,
    });
    // Everything but the per-member split, which for one member says nothing new.
    return {
      from: summary.from,
      to: summary.to,
      total: summary.total,
      byFeature: summary.byFeature,
      byMonth: summary.byMonth,
      unratedRuns: summary.unratedRuns,
      unpricedModels: summary.unpricedModels,
      unsettledAttempts: summary.unsettledAttempts,
    };
  },
});
export const memberUsage = createMemberUsage();

/* Subscriptions phase 5e: one organization's AI provider cost over a window, for the staff
   alerts. `floorMicros` adds up the runs whose models all had a price, so a missing price makes
   the cost a lower bound, never a guess. */
export type OrganizationCost = { costMicros: number | null; floorMicros: number; credits: number; unpricedModels: string[] };
export const createOrganizationCost = (repository: UsageRepository = postgresUsageRepository) => ({
  async of(organizationMongoId: string, window: { from: Date; to: Date }): Promise<OrganizationCost> {
    const { runs, rules, prices } = await repository.load({ organizationMongoId, from: window.from, to: window.to });
    const summary = summarizeUsage({ from: window.from, to: window.to, runs, rules, prices });
    let floorMicros = 0;
    for (const run of runs) floorMicros += costFor(run, prices) ?? 0;
    return { costMicros: summary.total.costMicros, floorMicros, credits: summary.total.credits, unpricedModels: summary.unpricedModels };
  },
});
export const organizationCost = createOrganizationCost();
