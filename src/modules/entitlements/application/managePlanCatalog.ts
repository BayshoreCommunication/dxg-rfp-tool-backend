/* The plan catalog editor for RFPilot staff (subscriptions phase 2b). Staff create plans, draft
   and publish versions, retire plans, and add credit rates and model prices. Every write is
   checked in planCatalogEdits.ts, then made through the narrow database functions of migration
   069, which record who did it and why. Organizations are in MongoDB, so moving them onto a new
   version is done here, around the publish:

   - "at_renewal" (the default): organizations on the plan stay on the version they have. Before
     publishing, every organization on the plan that isn't yet held on a version is held on the
     current one, so nothing changes for them; new organizations get the new version. Renewal
     comes with Stripe (phase 3); until then staff move them with "move organizations".
   - "now": after publishing, every organization on the plan is moved to the new version.

   A lower limit never takes away what an organization already has: the gates refuse adding more. */

import { FALLBACK_PLAN, FEATURE_KEYS, LIMIT_KEYS, type LimitKey } from "../domain/planCatalog";
import {
  CatalogEditError,
  diffVersions,
  parseCompleteFeatures,
  parseCompleteLimits,
  parseCreditRule,
  parseDraft,
  parseModelPrice,
  parseNewPlan,
  parsePlanUpdate,
  parsePublish,
  parseReason,
  type CreditRuleInput,
  type DraftInput,
  type ModelPriceInput,
  type NewPlan,
  type PlanUpdate,
  type PublishMode,
} from "../domain/planCatalogEdits";
import { featureModeOf, isEnforcementGate, modeOf, type EnforcementGate, type EnforcementMode } from "../domain/limits";
import { isPlanStaff, type PlanStaff } from "./manageOrganizationPlans";

export type StoredVersion = {
  version: number;
  status: "draft" | "published";
  allowancePeriod: "lifetime" | "monthly";
  limits: Record<string, unknown>;
  features: Record<string, unknown>;
  priceMonthlyCents: number | null;
  priceYearlyCents: number | null;
  currency: string;
  note: string | null;
  publishedAt: Date | null;
  createdAt: Date;
};

export type StoredPlan = {
  key: string;
  name: string;
  visibility: "public" | "hidden";
  sortOrder: number;
  retiredAt: Date | null;
  versions: StoredVersion[];
};

export type StoredCreditRule = {
  id: string; feature: string; unit: string; credits: number; reserveCredits: number; effectiveFrom: Date; note: string | null;
};
export type StoredModelPrice = {
  id: string; provider: string; model: string; inputMicrosPerMillion: number; outputMicrosPerMillion: number; effectiveFrom: Date;
};
export type CatalogChange = {
  id: string; action: string; planKey: string | null; planVersion: number | null; actorAdminId: string;
  reason: string; detail: Record<string, unknown>; createdAt: Date;
};

type Actor = { actor: string; reason: string };

/** The Postgres side: reads as the API, writes only through migration 069's functions. */
export interface PlanCatalogStore {
  plans(): Promise<StoredPlan[]>;
  creditRules(): Promise<StoredCreditRule[]>;
  modelPrices(): Promise<StoredModelPrice[]>;
  history(limit: number): Promise<CatalogChange[]>;
  createPlan(plan: Omit<NewPlan, "reason"> & Actor): Promise<void>;
  updatePlan(key: string, update: Omit<PlanUpdate, "reason"> & Actor): Promise<void>;
  saveDraft(key: string, draft: Omit<DraftInput, "reason"> & Actor): Promise<number>;
  discardDraft(key: string, by: Actor): Promise<number>;
  /** `held`: organizations held on their version first ("at_renewal"), kept in the record. */
  publish(key: string, version: number, mode: PublishMode, held: number, by: Actor): Promise<void>;
  /** `moved: null` records a move that failed partway. */
  recordMove(key: string, version: number, moved: number | null, by: Actor): Promise<void>;
  addCreditRule(rule: Omit<CreditRuleInput, "reason"> & Actor): Promise<string>;
  addModelPrice(price: Omit<ModelPriceInput, "reason"> & Actor): Promise<string>;
  /** The switch of each check added in phase 2c (migration 070). */
  enforcement(): Promise<{ gate: EnforcementGate; mode: EnforcementMode; updatedAt: Date | null }[]>;
  setEnforcement(gate: EnforcementGate, mode: EnforcementMode, by: Actor): Promise<void>;
}

/** Organizations on a plan, in MongoDB. Customer organizations only; legacy holding tenants are exempt. */
export interface PlanSubscribers {
  /** How many organizations are on the plan, and how many are held on each version (null: not held). */
  counts(planKey: string): Promise<{ total: number; byVersion: { version: number | null; organizations: number }[] }>;
  /** How many organizations on the plan already have more than `limit` of `key` (proposals, seats, teams). */
  over(planKey: string, key: LimitKey, limit: number): Promise<number | null>;
  /** Holds every organization on the plan that isn't held on a version on `version`. */
  holdUnheld(planKey: string, version: number): Promise<number>;
  /** Moves every organization on the plan held on another version onto `version`. */
  moveAll(planKey: string, version: number): Promise<number>;
}

type Dependencies = {
  store: PlanCatalogStore;
  subscribers: PlanSubscribers;
  /** Makes the next plan check re-read the catalog. */
  invalidate(): void;
  clock?: () => Date;
};

const forbidden = () => new CatalogEditError("PLAN_CATALOG_FORBIDDEN", "Only RFPilot staff can do that.", 403);
const notFound = (what: string) => new CatalogEditError("PLAN_NOT_FOUND", `${what} was not found.`, 404);

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const draftOf = (plan: StoredPlan) => plan.versions.find((version) => version.status === "draft") ?? null;
const latestOf = (plan: StoredPlan) =>
  plan.versions.filter((version) => version.status === "published").sort((a, b) => b.version - a.version)[0] ?? null;

export const createPlanCatalogManagement = (dependencies: Dependencies) => {
  const { store, subscribers } = dependencies;
  const now = () => (dependencies.clock ? dependencies.clock() : new Date());

  const assertStaff = (staff: PlanStaff) => {
    if (!isPlanStaff(staff)) throw forbidden();
  };

  const findPlan = async (key: string) => {
    const plan = (await store.plans()).find((entry) => entry.key === key);
    if (!plan) throw notFound("The plan");
    return plan;
  };

  const read = async () => {
    const [plans, creditRules, modelPrices, switches] = await Promise.all([
      store.plans(), store.creditRules(), store.modelPrices(), store.enforcement(),
    ]);
    const enforcement = new Map(switches.map((entry) => [entry.gate, entry.mode]));
    // Each registry entry's check: "always" (enforced before 2c), or its switch. A lifetime
    // proposal allowance is always enforced; the switch governs monthly ones.
    return {
      registry: {
        limits: LIMIT_KEYS.map((key) => {
          const mode = modeOf(enforcement, key);
          return { key, mode, enforced: mode === "enforce" || key === "proposals" };
        }),
        features: FEATURE_KEYS.map((key) => {
          const mode = featureModeOf(enforcement, key);
          return { key, mode, enforced: mode !== "report_only" };
        }),
      },
      enforcement: switches,
      plans: [...plans].sort((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key)),
      creditRules,
      modelPrices,
    };
  };

  /* What publishing the plan's draft would change: the limits and features against the current
     version, how many organizations are on the plan and on which version, and for each lowered
     limit how many are already over it (they keep what they have and can't add more). */
  const preview = async (plan: StoredPlan) => {
    const draft = draftOf(plan);
    if (!draft) throw new CatalogEditError("NO_DRAFT", "This plan has no draft to publish.", 409);
    const next = { limits: parseCompleteLimits(draft.limits), features: parseCompleteFeatures(draft.features) };
    const latest = latestOf(plan);
    const current = latest ? { limits: parseCompleteLimits(latest.limits), features: parseCompleteFeatures(latest.features) } : null;
    const diff = diffVersions(current, next);
    const counts = await subscribers.counts(plan.key);
    const overLowered = await Promise.all(diff.limits.filter((change) => change.lowered && change.to !== null).map(async (change) => ({
      key: change.key,
      limit: change.to as number,
      // null: not counted here (AI credits are counted per month from phase 2c).
      organizationsOver: await subscribers.over(plan.key, change.key, change.to as number),
    })));
    return {
      plan: plan.key,
      draftVersion: draft.version,
      currentVersion: latest?.version ?? null,
      allowancePeriod: draft.allowancePeriod,
      diff,
      organizations: counts,
      overLowered,
      // Monthly allowances can be published since phase 2c (migration 070), which counts them.
      publishable: true,
    };
  };


  /* Moves the plan's organizations and records it either way: a move that failed partway is
     recorded as failed (some organizations may have moved), so the record never misses one.
     Returns the count, or null when the move failed; staff can run it again. */
  const moveAndRecord = async (key: string, version: number, by: Actor): Promise<number | null> => {
    let moved: number | null = null;
    try {
      moved = await subscribers.moveAll(key, version);
    } catch (error) {
      console.error("Plan catalog: moving organizations failed:", error instanceof Error ? error.message : "unknown");
    }
    try {
      await store.recordMove(key, version, moved, by);
    } catch (error) {
      console.error("Plan catalog: recording the move failed:", error instanceof Error ? error.message : "unknown");
    }
    return moved;
  };
  return {
    async read(staff: PlanStaff) {
      assertStaff(staff);
      return read();
    },

    async history(staff: PlanStaff, limit: unknown) {
      assertStaff(staff);
      const count = typeof limit === "string" && /^\d{1,3}$/.test(limit) ? Math.min(200, Math.max(1, Number(limit))) : 50;
      return { changes: await store.history(count) };
    },

    async createPlan(staff: PlanStaff, input: unknown) {
      assertStaff(staff);
      const plan = parseNewPlan(record(input));
      if ((await store.plans()).some((entry) => entry.key === plan.key)) {
        throw new CatalogEditError("PLAN_KEY_TAKEN", "A plan with this key already exists. Keys can't be reused.", 409);
      }
      await store.createPlan({ ...plan, actor: staff.adminId });
      return read();
    },

    async updatePlan(staff: PlanStaff, key: string, input: unknown) {
      assertStaff(staff);
      const update = parsePlanUpdate(record(input));
      const plan = await findPlan(key);
      if (update.retired && plan.key === "free_trial") {
        throw new CatalogEditError("FALLBACK_PLAN_REQUIRED", "The free trial can't be retired: organizations without a plan are held to it.", 409);
      }
      await store.updatePlan(plan.key, { ...update, actor: staff.adminId });
      dependencies.invalidate();
      return read();
    },

    async saveDraft(staff: PlanStaff, key: string, input: unknown) {
      assertStaff(staff);
      const draft = parseDraft(record(input));
      const plan = await findPlan(key);
      if (plan.key === "free_trial" && draft.allowancePeriod !== "lifetime") {
        throw new CatalogEditError("FALLBACK_PLAN_REQUIRED", "The free trial keeps a lifetime allowance.", 409);
      }
      const version = await store.saveDraft(plan.key, { ...draft, actor: staff.adminId });
      return { version, catalog: await read() };
    },

    async discardDraft(staff: PlanStaff, key: string, input: unknown) {
      assertStaff(staff);
      const reason = parseReason(record(input).reason);
      const plan = await findPlan(key);
      if (!draftOf(plan)) throw new CatalogEditError("NO_DRAFT", "This plan has no draft.", 409);
      await store.discardDraft(plan.key, { actor: staff.adminId, reason });
      return read();
    },

    async preview(staff: PlanStaff, key: string) {
      assertStaff(staff);
      return preview(await findPlan(key));
    },

    async publish(staff: PlanStaff, key: string, input: unknown) {
      assertStaff(staff);
      const request = parsePublish(record(input));
      const plan = await findPlan(key);
      const draft = draftOf(plan);
      if (!draft || draft.version !== request.version) {
        throw new CatalogEditError("DRAFT_CHANGED", "The draft changed or was published since you reviewed it. Reload and review it again.", 409);
      }
      if (plan.key === FALLBACK_PLAN && draft.allowancePeriod !== "lifetime") {
        throw new CatalogEditError("FALLBACK_PLAN_REQUIRED", "The free trial keeps a lifetime allowance.", 409);
      }
      // A stored draft is checked again: every registry limit and feature must be set.
      parseCompleteLimits(draft.limits);
      parseCompleteFeatures(draft.features);
      const by = { actor: staff.adminId, reason: request.reason };
      const latest = latestOf(plan);
      // Hold first: if publishing then fails, holding organizations on the version they already
      // have changed nothing for them.
      const held = request.mode === "at_renewal" && latest ? await subscribers.holdUnheld(plan.key, latest.version) : 0;
      await store.publish(plan.key, draft.version, request.mode, held, by);
      dependencies.invalidate();
      let moved: number | null = 0;
      if (request.mode === "now") moved = await moveAndRecord(plan.key, draft.version, by);
      return { published: { plan: plan.key, version: draft.version, mode: request.mode }, held, moved, catalog: await read() };
    },

    /** Moves every organization on the plan to its latest published version. */
    async moveOrganizations(staff: PlanStaff, key: string, input: unknown) {
      assertStaff(staff);
      const reason = parseReason(record(input).reason);
      const plan = await findPlan(key);
      const latest = latestOf(plan);
      if (!latest) throw new CatalogEditError("NO_PUBLISHED_VERSION", "This plan has no published version.", 409);
      const moved = await moveAndRecord(plan.key, latest.version, { actor: staff.adminId, reason });
      if (moved === null) throw new Error("moving organizations failed");
      return { plan: plan.key, version: latest.version, moved };
    },

    async addCreditRule(staff: PlanStaff, input: unknown) {
      assertStaff(staff);
      const rule = parseCreditRule(record(input), now());
      const id = await store.addCreditRule({ ...rule, actor: staff.adminId });
      return { id, catalog: await read() };
    },

    async addModelPrice(staff: PlanStaff, input: unknown) {
      assertStaff(staff);
      const price = parseModelPrice(record(input), now());
      const id = await store.addModelPrice({ ...price, actor: staff.adminId });
      return { id, catalog: await read() };
    },

    /** Sets one check's switch: "report_only" (record what it would refuse) or "enforce". */
    async setEnforcement(staff: PlanStaff, gate: string, input: unknown) {
      assertStaff(staff);
      if (!isEnforcementGate(gate)) throw notFound("That check");
      const fields = record(input);
      if (fields.mode !== "report_only" && fields.mode !== "enforce") {
        throw new CatalogEditError("INVALID_CATALOG_EDIT", "mode must be report_only or enforce.", 400);
      }
      const reason = parseReason(fields.reason);
      await store.setEnforcement(gate, fields.mode, { actor: staff.adminId, reason });
      dependencies.invalidate();
      return read();
    },
  };
};

export type PlanCatalogManagement = ReturnType<typeof createPlanCatalogManagement>;
