import {
  PLAN_FEATURES,
  entitlementsOf,
  isPlanExempt,
  planIdOf,
  resolveCatalog,
  type CatalogSource,
  type PlanId,
} from "../domain/plans";
import { FALLBACK_PLAN, type PlanCatalog } from "../domain/planCatalog";

/* Plan management (ORG-603, DXG decision Q2). RFPilot staff, signed in to the admin app with an
   `admins` account, see every customer organization's plan and RFP usage and change the plan.
   This is the only place a plan is raised: an organization's own members reach `plan` only
   through onboarding, which offers the self-service plans and never `full_access`. Every change
   writes an audit event in the organization whose plan changed. */

export const PLAN_AUDIT = { changed: "organization.plan_changed" } as const;

export class PlanManagementError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
    this.name = "PlanManagementError";
  }
}

/** A signed-in admin-app account. Role and account type come from the stored account. */
export type PlanStaff = { adminId: string; organizationId: string; role?: string; accountType?: string; correlationId: string };

const STAFF_ROLES = ["admin", "super_admin", "superadmin"];
export const isPlanStaff = (staff: Pick<PlanStaff, "role" | "accountType">) =>
  staff.accountType === "admin" && STAFF_ROLES.includes(String(staff.role ?? "").toLowerCase().trim().replace(/[\s-]/g, "_"));

export type OrganizationPlanRecord = {
  id: string;
  name: string;
  slug: string;
  status: string;
  kind: string;
  /** As stored: absent on rows older than plans, and never trusted to be a known plan. */
  plan: string | null;
  planVersion?: number | null;
  proposalsCreated: number | null;
  createdAt: Date | null;
  /** Since when RFPilot staff have had the organization blocked; null or absent when it is not
      (decided by organizationBlock/domain.ts, never by `status`). */
  blockedAt?: Date | null;
  /** Subscriptions phase 3a: a live Stripe subscription sets the plan; staff can't change it. */
  billedByStripe?: boolean;
};

export type PlanChangeRecord = {
  at: Date;
  actorId: string | null;
  fromPlan: string | null;
  toPlan: string | null;
  note: string | null;
};

export type PlanChangeAudit = {
  actorUserId: string;
  action: string;
  reason: string;
  correlationId: string;
  metadata: Record<string, unknown>;
};

/** Subscriptions phase 5b: the staff list's billing filters, applied in the directory query. */
export type BillingFilter = "active" | "past_due" | "canceling" | "none";
export const BILLING_FILTERS: readonly BillingFilter[] = ["active", "past_due", "canceling", "none"];
/** Near: some limit at 80% or more and none reached. Over: some limit reached. */
export type UsageFilter = "near" | "over";
export const USAGE_FILTERS: readonly UsageFilter[] = ["near", "over"];

export type StaffMeter = { used: number; limit: number | null };
/** One organization's billing state and use against its limits, for the staff list (phase 5b). */
export type StaffBillingRow = {
  status: string;
  renewsAt: string | null;
  cancelsAtPeriodEnd: boolean;
  graceEndsAt: string | null;
  /** The month monthly meters count ("YYYY-MM"), or null for lifetime allowances. */
  period: string | null;
  usage: { proposals: StaffMeter; aiCredits: StaffMeter | null; seats: StaffMeter };
};

/** The highest share of any limit used: "over" when one is reached, "near" from 80%. A limit of 0
    (not on the plan) or none (unlimited) counts as neither. */
export const usageBandOf = (row: StaffBillingRow): UsageFilter | null => {
  let band: UsageFilter | null = null;
  for (const meter of [row.usage.proposals, row.usage.aiCredits, row.usage.seats]) {
    if (!meter || meter.limit === null || meter.limit <= 0) continue;
    if (meter.used >= meter.limit) return "over";
    if (meter.used >= meter.limit * 0.8) band = "near";
  }
  return band;
};

export interface OrganizationPlanDirectory {
  // Customer organizations only: legacy holding tenants are exempt from plans and never listed.
  list(input: { search: string; skip: number; limit: number; plan?: { key: string; orMissing: boolean } | null; billing?: BillingFilter | null }): Promise<{ organizations: OrganizationPlanRecord[]; total: number }>;
  find(organizationId: string): Promise<OrganizationPlanRecord | null>;
  /* Sets the plan only while the stored plan is still `expectedPlan`, and writes the audit event
     in the same transaction, so a plan never changes without its event. Null when the
     organization is gone or its plan changed in the meantime. */
  changePlan(input: { organizationId: string; expectedPlan: string | null; plan: PlanId; planVersion: number; audit: PlanChangeAudit }): Promise<OrganizationPlanRecord | null>;
  history(organizationId: string, limit: number): Promise<PlanChangeRecord[]>;
  staffNames(adminIds: readonly string[]): Promise<Map<string, string>>;
}

type Dependencies = {
  directory: OrganizationPlanDirectory;
  isValidId(value: string): boolean;
  env?: NodeJS.ProcessEnv;
  /** The plan catalog, refreshed when due. Tests pass `env` instead to use the built-in plans. */
  catalog?: () => Promise<PlanCatalog>;
  /** Phase 5b: one organization's billing row (from the billing summary). Null when it can't be read. */
  billingRow?: (organizationId: string) => Promise<StaffBillingRow | null>;
};

const PER_PAGE = 20;
/** The near/over-limit filter reads each candidate's usage: at most this many, in name order. */
const USAGE_SCAN_MAX = 1000;
const ROW_CONCURRENCY = 6;
const HISTORY_LIMIT = 20;
const NOTE_MAX = 500;

const notFound = () => new PlanManagementError("ORGANIZATION_NOT_FOUND", "Organization not found.", 404);

const pageOf = (value: unknown) => {
  const parsed = Number.parseInt(String(value ?? "1"), 10);
  return Number.isNaN(parsed) || parsed < 1 ? 1 : Math.min(parsed, 10_000);
};

const parseNote = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new PlanManagementError("INVALID_PLAN_NOTE", "The note must be text.", 400);
  const note = value.trim();
  if (note.length > NOTE_MAX) throw new PlanManagementError("INVALID_PLAN_NOTE", `The note can be at most ${NOTE_MAX} characters.`, 400);
  return note || null;
};

export const createOrganizationPlanManagement = (dependencies: Dependencies) => {
  const { directory } = dependencies;
  const catalogNow = async (): Promise<PlanCatalog> =>
    resolveCatalog(dependencies.env ?? (dependencies.catalog ? await dependencies.catalog() : process.env));

  /* Each organization's billing row, a few at a time. A row that fails to read is left out (the list
     shows "unavailable" for it) rather than failing the whole page. */
  const rowsOf = async (ids: readonly string[]): Promise<Map<string, StaffBillingRow>> => {
    const rows = new Map<string, StaffBillingRow>();
    const read = dependencies.billingRow;
    if (!read) return rows;
    for (let start = 0; start < ids.length; start += ROW_CONCURRENCY) {
      await Promise.all(ids.slice(start, start + ROW_CONCURRENCY).map(async (id) => {
        try {
          const row = await read(id);
          if (row) rows.set(id, row);
        } catch {
          // Left out: shown as unavailable.
        }
      }));
    }
    return rows;
  };
  // `billing` is present only when the server reads billing rows: null for a row it couldn't read.
  const billingField = (rows: Map<string, StaffBillingRow>, id: string) =>
    dependencies.billingRow ? { billing: rows.get(id) ?? null } : {};

  const assertStaff = (staff: PlanStaff) => {
    if (!isPlanStaff(staff)) throw new PlanManagementError("PLAN_MANAGEMENT_FORBIDDEN", "Only RFPilot staff can do that.", 403);
  };

  const view = (organization: OrganizationPlanRecord, catalog: CatalogSource) => {
    const { plan, proposals, features } = entitlementsOf(organization, catalog);
    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      status: organization.status,
      createdAt: organization.createdAt,
      plan,
      proposals,
      features,
      // Present ONLY while RFPilot staff have the organization blocked: `blocked: true` and since
      // when. An organization that is not blocked answers exactly as before this field existed.
      // Not who did it: that is in the staff organization's audit trail.
      ...(organization.blockedAt ? { blocked: true as const, blockedAt: organization.blockedAt } : {}),
    };
  };

  // The plans staff can give an organization: every published plan in the catalog that isn't retired.
  const assignable = (catalog: PlanCatalog) =>
    [...catalog.plans.values()].filter((plan) => !plan.retired).sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key));
  const plans = (catalog: PlanCatalog) =>
    assignable(catalog).map((plan) => ({
      id: plan.key,
      name: plan.name,
      proposalLimit: plan.limits.proposals,
      features: Object.fromEntries(PLAN_FEATURES.map((feature) => [feature, plan.features[feature]])),
    }));

  // A holding tenant reads as missing: plans don't apply to it, and staff place it (ORG-110) first.
  const load = async (organizationId: string) => {
    if (!dependencies.isValidId(organizationId)) throw notFound();
    const organization = await directory.find(organizationId);
    if (!organization || isPlanExempt(organization)) throw notFound();
    return organization;
  };

  const historyOf = async (organizationId: string) => {
    const events = await directory.history(organizationId, HISTORY_LIMIT);
    const names = await directory.staffNames([...new Set(events.flatMap((event) => (event.actorId ? [event.actorId] : [])))]);
    return events.map((event) => ({
      at: event.at,
      fromPlan: event.fromPlan,
      toPlan: event.toPlan,
      note: event.note,
      changedBy: event.actorId ? { id: event.actorId, name: names.get(event.actorId) ?? null } : null,
    }));
  };

  return {
    /* Phase 5b filters: `plan` (a catalog plan key; the free trial also matches organizations
       with no plan stored), `billing` (active, past_due, canceling, none) and `usage` (near, over).
       An unknown filter value is ignored, not refused, so an old link still opens the list. */
    async list(staff: PlanStaff, query: { page?: unknown; search?: unknown; plan?: unknown; billing?: unknown; usage?: unknown }) {
      assertStaff(staff);
      const page = pageOf(query.page);
      const search = String(query.search ?? "").trim().slice(0, 100);
      const catalog = await catalogNow();
      const planKey = typeof query.plan === "string" && catalog.plans.has(query.plan) ? query.plan : null;
      const billing = BILLING_FILTERS.find((value) => value === query.billing) ?? null;
      const usage = dependencies.billingRow ? USAGE_FILTERS.find((value) => value === query.usage) ?? null : null;
      const plan = planKey ? { key: planKey, orMissing: planKey === FALLBACK_PLAN } : null;
      const filters = { search, plan: planKey, billing, usage };

      if (!usage) {
        const { organizations, total } = await directory.list({ search, plan, billing, skip: (page - 1) * PER_PAGE, limit: PER_PAGE });
        const rows = await rowsOf(organizations.map((organization) => organization.id));
        const totalPages = Math.ceil(total / PER_PAGE) || 1;
        return {
          organizations: organizations.map((organization) => ({ ...view(organization, catalog), ...billingField(rows, organization.id) })),
          plans: plans(catalog),
          pagination: { page, perPage: PER_PAGE, total, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 },
          filters,
        };
      }

      // Usage lives in two databases, so the near/over filter reads each candidate's row and pages
      // the matches here. `scan` says how many were read and whether there were more.
      const candidates = await directory.list({ search, plan, billing, skip: 0, limit: USAGE_SCAN_MAX + 1 });
      const checked = candidates.organizations.slice(0, USAGE_SCAN_MAX);
      const rows = await rowsOf(checked.map((organization) => organization.id));
      const matches = checked.filter((organization) => {
        const row = rows.get(organization.id);
        return row ? usageBandOf(row) === usage : false;
      });
      const total = matches.length;
      const totalPages = Math.ceil(total / PER_PAGE) || 1;
      return {
        organizations: matches.slice((page - 1) * PER_PAGE, page * PER_PAGE)
          .map((organization) => ({ ...view(organization, catalog), ...billingField(rows, organization.id) })),
        plans: plans(catalog),
        pagination: { page, perPage: PER_PAGE, total, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 },
        filters,
        scan: { checked: checked.length, truncated: candidates.organizations.length > USAGE_SCAN_MAX },
      };
    },

    async get(staff: PlanStaff, organizationId: string) {
      assertStaff(staff);
      const organization = await load(organizationId);
      const catalog = await catalogNow();
      return { organization: view(organization, catalog), plans: plans(catalog), history: await historyOf(organization.id) };
    },

    /* Raising and lowering are both allowed. The gates read the plan on every request, so the
       change applies at once: after a downgrade the locked features are refused and RFP creation
       stops once the count is at the limit, while existing RFPs and stored vendor responses stay.
       AI jobs queued before a downgrade finish (DECISIONS 2026-11-10, ORG-603). */
    async change(staff: PlanStaff, organizationId: string, input: { plan?: unknown; note?: unknown }) {
      assertStaff(staff);
      const catalog = await catalogNow();
      const choices = assignable(catalog).map((entry) => entry.key);
      if (typeof input.plan !== "string" || !choices.includes(input.plan)) {
        throw new PlanManagementError("INVALID_PLAN", `Choose one of these plans: ${choices.join(", ")}.`, 400);
      }
      const plan: PlanId = input.plan;
      const note = parseNote(input.note);
      const organization = await load(organizationId);
      if (organization.billedByStripe) {
        throw new PlanManagementError("PLAN_MANAGED_BY_BILLING", "This organization pays through Stripe, so its plan follows its subscription. Change it in Stripe.", 409);
      }
      const fromPlan = planIdOf(organization, catalog);
      if (fromPlan === plan) {
        return { organization: view(organization, catalog), plans: plans(catalog), history: await historyOf(organization.id), changed: false };
      }
      const updated = await directory.changePlan({
        organizationId: organization.id,
        expectedPlan: organization.plan,
        plan,
        // A plan given by staff starts on its latest published version.
        planVersion: catalog.plans.get(plan)?.version ?? 1,
        audit: {
          actorUserId: staff.adminId,
          action: PLAN_AUDIT.changed,
          reason: "staff_plan_change",
          correlationId: staff.correlationId,
          metadata: {
            fromPlan,
            toPlan: plan,
            toPlanVersion: catalog.plans.get(plan)?.version ?? 1,
            proposalsCreated: Math.max(0, Math.floor(organization.proposalsCreated ?? 0)),
            actorAccountType: "admin",
            actorOrganizationId: staff.organizationId,
            ...(note ? { note } : {}),
          },
        },
      });
      if (!updated) {
        throw new PlanManagementError("PLAN_CHANGE_CONFLICT", "This organization's plan was just changed by someone else. Reload and try again.", 409);
      }
      return { organization: view(updated, catalog), plans: plans(catalog), history: await historyOf(updated.id), changed: true };
    },
  };
};

export type OrganizationPlanManagement = ReturnType<typeof createOrganizationPlanManagement>;
