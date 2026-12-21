import { hasOrganizationAction } from "../identity/domain/authorizationPolicy";
import { USAGE_FEATURES, UsageMeteringError, type UsageFeature } from "./domain";

/* Subscriptions phase 4b (D4): the organization's own usage page, for its Owner and Admins. It reads
   the usage record (usage_events), the same charged numbers the plan limits and the Plan & billing
   meters count: AI credits by member, by feature and by month, proposals created by member, and
   RFPilot's corrections per month. Never the provider cost, staff names or staff notes, and no
   proposal content. Members are named only when they belong (or belonged) to this organization. */

export const MAX_USAGE_MONTHS = 12;
export const DEFAULT_USAGE_MONTHS = 6;

/** One group of usage events: a month, a member (null: not tied to a member), a type and feature. */
export type UsageEventRow = {
  month: string;
  memberUserMongoId: string | null;
  eventType: "ai_run" | "proposal_created" | "staff_adjustment";
  feature: UsageFeature | null;
  events: number;
  credits: number;
};

/** active: still a member (active, suspended or invited); false once removed. */
export type MemberRecord = { name: string; email: string; active: boolean };

export interface UsageReportSource {
  /** Grouped usage events of the organization (its tenant), for months in [from, to). */
  rows(organizationMongoId: string, fromMonth: string, toMonth: string): Promise<UsageEventRow[]>;
  /** People who are or were members of this organization: the given ids, plus every active member. */
  members(organizationMongoId: string, userIds: string[]): Promise<Map<string, MemberRecord>>;
}

type Totals = { credits: number; proposals: number };
export type OrganizationUsageReport = {
  months: string[];
  total: Totals & { adjustedCredits: number };
  byMonth: Array<{ month: string } & Totals & { adjustedCredits: number }>;
  byFeature: Array<{ feature: UsageFeature; credits: number }>;
  byMember: Array<{ key: string; name: string | null; email: string | null; active: boolean; former: boolean } & Totals>;
  /** The CSV rows: one per month, member and kind of use. */
  lines: Array<{ month: string; member: string; email: string | null; kind: UsageFeature | "proposals" | "adjustment"; quantity: number; credits: number }>;
};

const ID = /^[0-9a-f]{24}$/;
const NOBODY = "unattributed";

/** The months shown: the last `count` calendar months (UTC), this one included, oldest first. */
export const usageMonths = (countInput: unknown, now: Date): string[] => {
  let count = DEFAULT_USAGE_MONTHS;
  if (countInput !== undefined && countInput !== "") {
    const parsed = typeof countInput === "string" && /^\d{1,2}$/.test(countInput) ? Number(countInput) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_USAGE_MONTHS) {
      throw new UsageMeteringError("INVALID_USAGE_RANGE", `months must be a whole number from 1 to ${MAX_USAGE_MONTHS}.`, 400);
    }
    count = parsed;
  }
  const months: string[] = [];
  for (let back = count - 1; back >= 0; back -= 1) {
    months.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 7));
  }
  return months;
};

const nextMonth = (month: string) => {
  const [year, m] = month.split("-").map(Number);
  return new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 7);
};

export const createOrganizationUsageReport = (dependencies: { source: UsageReportSource; now?: () => Date }) =>
  async (member: { organizationId: string; roles: readonly string[] }, query: { months?: unknown }): Promise<OrganizationUsageReport> => {
    if (!hasOrganizationAction(member.roles, "usage:read")) {
      throw new UsageMeteringError("FORBIDDEN", "Only the Owner and Admins can see the organization's usage.", 403);
    }
    if (!ID.test(member.organizationId)) throw new UsageMeteringError("ORGANIZATION_NOT_FOUND", "Organization not found.", 404);
    const months = usageMonths(query.months, dependencies.now?.() ?? new Date());
    const rows = (await dependencies.source.rows(member.organizationId, months[0], nextMonth(months[months.length - 1])))
      .filter((row) => months.includes(row.month));
    const ids = [...new Set(rows.flatMap((row) => (row.eventType !== "staff_adjustment" && row.memberUserMongoId && ID.test(row.memberUserMongoId) ? [row.memberUserMongoId] : [])))];
    const people = await dependencies.source.members(member.organizationId, ids);

    const byMonth = new Map(months.map((month) => [month, { month, credits: 0, proposals: 0, adjustedCredits: 0 }]));
    const byFeature = new Map<UsageFeature, number>();
    const byMember = new Map<string, Totals>();
    const lines: OrganizationUsageReport["lines"] = [];
    const keyOf = (row: UsageEventRow) => (row.memberUserMongoId && people.has(row.memberUserMongoId) ? row.memberUserMongoId : NOBODY);
    const labelOf = (key: string) => (key === NOBODY ? "Not linked to a member" : people.get(key)?.name || "Member");

    for (const row of rows) {
      const month = byMonth.get(row.month)!;
      if (row.eventType === "staff_adjustment") {
        // RFPilot's corrections: counted against no member, and shown without who made them or why.
        month.adjustedCredits += row.credits;
        lines.push({ month: row.month, member: "RFPilot adjustment", email: null, kind: "adjustment", quantity: row.events, credits: row.credits });
        continue;
      }
      const key = keyOf(row);
      const totals = byMember.get(key) ?? { credits: 0, proposals: 0 };
      if (row.eventType === "proposal_created") {
        month.proposals += row.events;
        totals.proposals += row.events;
        lines.push({ month: row.month, member: labelOf(key), email: people.get(key)?.email ?? null, kind: "proposals", quantity: row.events, credits: 0 });
      } else if (row.feature && (USAGE_FEATURES as readonly string[]).includes(row.feature)) {
        month.credits += row.credits;
        totals.credits += row.credits;
        byFeature.set(row.feature, (byFeature.get(row.feature) ?? 0) + row.credits);
        lines.push({ month: row.month, member: labelOf(key), email: people.get(key)?.email ?? null, kind: row.feature, quantity: row.events, credits: row.credits });
      }
      byMember.set(key, totals);
    }
    // Every active member is listed, with nothing used if so.
    for (const [id, person] of people) if (person.active && !byMember.has(id)) byMember.set(id, { credits: 0, proposals: 0 });

    const monthRows = [...byMonth.values()];
    const sum = (pick: (row: (typeof monthRows)[number]) => number) => monthRows.reduce((total, row) => total + pick(row), 0);
    return {
      months,
      total: { credits: sum((row) => row.credits), proposals: sum((row) => row.proposals), adjustedCredits: sum((row) => row.adjustedCredits) },
      byMonth: monthRows,
      byFeature: [...byFeature].map(([feature, credits]) => ({ feature, credits })).sort((a, b) => b.credits - a.credits || a.feature.localeCompare(b.feature)),
      byMember: [...byMember]
        .map(([key, totals]) => {
          const person = key === NOBODY ? undefined : people.get(key);
          return {
            key: key === NOBODY ? NOBODY : `m${[...people.keys()].indexOf(key) + 1}`,
            name: person?.name || null,
            email: person?.email || null,
            active: person?.active ?? false,
            former: Boolean(person && !person.active),
            ...totals,
          };
        })
        .sort((a, b) => b.credits - a.credits || b.proposals - a.proposals || (a.name ?? "~").localeCompare(b.name ?? "~")),
      lines: lines.sort((a, b) => a.month.localeCompare(b.month) || a.member.localeCompare(b.member) || a.kind.localeCompare(b.kind)),
    };
  };
