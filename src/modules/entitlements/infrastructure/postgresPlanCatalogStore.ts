import { isEnforcementGate, type EnforcementGate, type EnforcementMode } from "../domain/limits";
import type { PoolClient } from "pg";
import { withPostgresTransaction } from "../../../../config/postgres";
import { CatalogEditError } from "../domain/planCatalogEdits";
import type {
  CatalogChange,
  PlanCatalogStore,
  StoredCreditRule,
  StoredModelPrice,
  StoredPlan,
  StoredVersion,
} from "../application/managePlanCatalog";

/* Reads the platform catalog as the API (tenants may read platform rows), and writes ONLY through
   the functions of migration 069, which run as rfpilot_catalog_writer and record every change. No
   tenant context is set: these are platform rows, and the functions refuse anything else. */

const run = <T>(work: (client: PoolClient) => Promise<T>): Promise<T> =>
  withPostgresTransaction(work).catch((error: unknown) => {
    throw translate(error);
  });

// Database refusals become answers staff can act on; nothing from the database is shown as is.
const translate = (error: unknown): unknown => {
  const code = (error as { code?: string })?.code;
  const message = error instanceof Error ? error.message : "";
  if (code === "23505") return new CatalogEditError("CATALOG_CONFLICT", "That already exists. Reload and try again.", 409);
  if (code === "P0002") return new CatalogEditError("PLAN_NOT_FOUND", "The plan or draft was not found. Reload and try again.", 404);
  if (code === "23514" || code === "22P02" || code === "22003") return new CatalogEditError("INVALID_CATALOG_EDIT", "The database refused this value.", 400);
  if (code === "P0001" && /cannot change|cannot be renamed|cannot be truncated|permanent record/.test(message)) {
    return new CatalogEditError("CATALOG_IMMUTABLE", "Published versions and plan keys can't be changed.", 409);
  }
  return error;
};

type VersionRow = {
  key: string; name: string; visibility: "public" | "hidden"; sort_order: number; retired_at: Date | null;
  version: number | null; status: "draft" | "published" | null; allowance_period: "lifetime" | "monthly" | null;
  limits: Record<string, unknown> | null; features: Record<string, unknown> | null; price_monthly_cents: number | null;
  price_yearly_cents: number | null; currency: string | null; note: string | null; published_at: Date | null; created_at: Date | null;
};

export const postgresPlanCatalogStore: PlanCatalogStore = {
  async plans() {
    const rows = await run((c) => c.query<VersionRow>(
      `SELECT p.key, p.name, p.visibility, p.sort_order, p.retired_at, v.version, v.status, v.allowance_period, v.limits,
              v.features, v.price_monthly_cents, v.price_yearly_cents, v.currency, v.note, v.published_at, v.created_at
         FROM rfpilot.plans p
         LEFT JOIN rfpilot.plan_versions v ON v.plan_id = p.id AND v.organization_id IS NULL
        WHERE p.organization_id IS NULL
        ORDER BY p.sort_order, p.key, v.version DESC`,
    ));
    const plans = new Map<string, StoredPlan>();
    for (const row of rows.rows) {
      const plan = plans.get(row.key) ?? { key: row.key, name: row.name, visibility: row.visibility, sortOrder: row.sort_order, retiredAt: row.retired_at, versions: [] };
      plans.set(row.key, plan);
      if (row.version === null) continue;
      const version: StoredVersion = {
        version: row.version,
        status: row.status as StoredVersion["status"],
        allowancePeriod: row.allowance_period as StoredVersion["allowancePeriod"],
        limits: row.limits ?? {},
        features: row.features ?? {},
        priceMonthlyCents: row.price_monthly_cents,
        priceYearlyCents: row.price_yearly_cents,
        currency: (row.currency ?? "usd").trim(),
        note: row.note,
        publishedAt: row.published_at,
        createdAt: row.created_at as Date,
      };
      plan.versions.push(version);
    }
    return [...plans.values()];
  },

  async creditRules() {
    const rows = await run((c) => c.query(
      `SELECT id, feature, unit, credits::float8 AS credits, reserve_credits, effective_from, note
         FROM rfpilot.credit_rules WHERE organization_id IS NULL ORDER BY feature, effective_from DESC`,
    ));
    return rows.rows.map((row): StoredCreditRule => ({
      id: row.id, feature: row.feature, unit: row.unit, credits: Number(row.credits), reserveCredits: row.reserve_credits,
      effectiveFrom: row.effective_from, note: row.note,
    }));
  },

  async modelPrices() {
    const rows = await run((c) => c.query(
      `SELECT id, provider, model, input_micros_per_million, output_micros_per_million, effective_from
         FROM rfpilot.ai_model_prices WHERE organization_id IS NULL ORDER BY provider, model, effective_from DESC`,
    ));
    return rows.rows.map((row): StoredModelPrice => ({
      id: row.id, provider: row.provider, model: row.model, inputMicrosPerMillion: Number(row.input_micros_per_million),
      outputMicrosPerMillion: Number(row.output_micros_per_million), effectiveFrom: row.effective_from,
    }));
  },

  async history(limit) {
    const rows = await run((c) => c.query("SELECT * FROM rfpilot.catalog_history($1)", [limit]));
    return rows.rows.map((row): CatalogChange => ({
      id: row.id, action: row.action, planKey: row.plan_key, planVersion: row.plan_version, actorAdminId: row.actor_admin_id,
      reason: row.reason, detail: row.detail ?? {}, createdAt: row.created_at,
    }));
  },

  async createPlan({ key, name, visibility, sortOrder, actor, reason }) {
    await run((c) => c.query("SELECT rfpilot.catalog_create_plan($1,$2,$3,$4,$5,$6)", [key, name, visibility, sortOrder, actor, reason]));
  },

  async updatePlan(key, { name, visibility, sortOrder, retired, actor, reason }) {
    await run((c) => c.query("SELECT rfpilot.catalog_update_plan($1,$2,$3,$4,$5,$6,$7)", [key, name, visibility, sortOrder, retired, actor, reason]));
  },

  async saveDraft(key, draft) {
    const result = await run((c) => c.query<{ version: number }>(
      "SELECT rfpilot.catalog_save_draft($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,$9,$10) AS version",
      [key, draft.allowancePeriod, JSON.stringify(draft.limits), JSON.stringify(draft.features), draft.priceMonthlyCents,
        draft.priceYearlyCents, draft.currency, draft.note, draft.actor, draft.reason],
    ));
    return result.rows[0].version;
  },

  async discardDraft(key, { actor, reason }) {
    const result = await run((c) => c.query<{ version: number }>("SELECT rfpilot.catalog_discard_draft($1,$2,$3) AS version", [key, actor, reason]));
    return result.rows[0].version;
  },

  async publish(key, version, mode, held, { actor, reason }) {
    await run((c) => c.query("SELECT rfpilot.catalog_publish($1,$2,$3,$4,$5,$6)", [key, version, mode, held, actor, reason]));
  },

  async recordMove(key, version, moved, { actor, reason }) {
    await run((c) => c.query("SELECT rfpilot.catalog_record_move($1,$2,$3,$4,$5)", [key, version, moved, actor, reason]));
  },

  async addCreditRule(rule) {
    const result = await run((c) => c.query<{ id: string }>(
      "SELECT rfpilot.catalog_add_credit_rule($1,$2,$3,$4,$5,$6,$7,$8) AS id",
      [rule.feature, rule.unit, rule.credits, rule.effectiveFrom, rule.reserveCredits, rule.note, rule.actor, rule.reason],
    ));
    return result.rows[0].id;
  },

  async addModelPrice(price) {
    const result = await run((c) => c.query<{ id: string }>(
      "SELECT rfpilot.catalog_add_model_price($1,$2,$3,$4,$5,$6,$7) AS id",
      [price.provider, price.model, price.inputMicrosPerMillion, price.outputMicrosPerMillion, price.effectiveFrom, price.actor, price.reason],
    ));
    return result.rows[0].id;
  },

  async enforcement() {
    const rows = await run((c) => c.query<{ gate: string; mode: string; updated_at: Date | null }>(
      "SELECT gate, mode, updated_at FROM rfpilot.plan_enforcement WHERE organization_id IS NULL ORDER BY gate",
    ));
    return rows.rows
      .filter((row) => isEnforcementGate(row.gate))
      .map((row) => ({ gate: row.gate as EnforcementGate, mode: (row.mode === "enforce" ? "enforce" : "report_only") as EnforcementMode, updatedAt: row.updated_at }));
  },

  async setEnforcement(gate, mode, { actor, reason }) {
    await run((c) => c.query("SELECT rfpilot.catalog_set_enforcement($1,$2,$3,$4)", [gate, mode, actor, reason]));
  },
};
