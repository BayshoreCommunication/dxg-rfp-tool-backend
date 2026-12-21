import { postgresEnabled, withPostgresTransaction } from "../../../../config/postgres";
import { installPlanCatalog, resolveCatalog } from "../domain/plans";
import {
  assertUsableCatalog,
  capFreeTrial,
  parseFeatures,
  parseLimits,
  type CatalogPlan,
  type PlanCatalog,
} from "../domain/planCatalog";
import { isEnforcementGate, REPORT_ONLY, type EnforcementGate, type EnforcementMode } from "../domain/limits";

/* Reads the plan catalog from Postgres and keeps it in memory, so every plan check stays a plain
   in-memory read. Until the catalog is first read the built-in plans apply (the same plans the code
   defined before the catalog). After that, a failed read keeps the last loaded catalog: a database
   problem never changes what an organization may do, and never falls back to unlimited. */

const FRESH_FOR_MS = 60_000;
const RETRY_AFTER_MS = 10_000;

let loaded: PlanCatalog | null = null;
let loadedAt = 0;
let nextAttemptAt = 0;
let inflight: Promise<void> | null = null;

type Row = {
  key: string; name: string; visibility: "public" | "hidden"; sort_order: number; retired: boolean;
  version: number; allowance_period: "lifetime" | "monthly"; limits: unknown; features: unknown;
};

const toPlan = (row: Row): CatalogPlan => ({
  key: row.key,
  name: row.name,
  version: row.version,
  visibility: row.visibility,
  sortOrder: row.sort_order,
  retired: row.retired,
  allowancePeriod: row.allowance_period,
  limits: parseLimits(row.limits),
  features: parseFeatures(row.features),
});

const readCatalog = async (): Promise<PlanCatalog> => {
  const switches = await withPostgresTransaction((c) => c.query<{ gate: string; mode: string }>(
    "SELECT gate, mode FROM rfpilot.plan_enforcement WHERE organization_id IS NULL",
  ));
  // A switch that is missing or unreadable is report_only: a new check never refuses by default.
  const enforcement = new Map<EnforcementGate, EnforcementMode>(REPORT_ONLY);
  for (const row of switches.rows) {
    if (isEnforcementGate(row.gate)) enforcement.set(row.gate, row.mode === "enforce" ? "enforce" : "report_only");
  }
  const rows = await withPostgresTransaction((c) => c.query<Row>(
    `SELECT p.key, p.name, p.visibility, p.sort_order, (p.retired_at IS NOT NULL) AS retired,
            v.version, v.allowance_period, v.limits, v.features
       FROM rfpilot.plans p
       JOIN rfpilot.plan_versions v ON v.plan_id = p.id AND v.status = 'published'
      WHERE p.organization_id IS NULL AND v.organization_id IS NULL
      ORDER BY p.key, v.version DESC`,
  ));
  const byPlan = new Map<string, Row[]>();
  for (const row of rows.rows) byPlan.set(row.key, [...(byPlan.get(row.key) ?? []), row]);
  const plans = new Map<string, CatalogPlan>();
  const versions = new Map<string, Map<number, CatalogPlan>>();
  for (const [key, published] of byPlan) {
    try {
      // One malformed version leaves the whole plan out (its organizations get the free trial).
      // Monthly versions are loaded since phase 2c, which counts proposals and credits per month.
      const parsed = published.map(toPlan);
      plans.set(key, parsed[0]);
      versions.set(key, new Map(parsed.map((plan) => [plan.version, plan])));
    } catch (error) {
      console.error("Plan catalog: plan left out:", key, error instanceof Error ? error.message : "invalid");
    }
  }
  return capFreeTrial(assertUsableCatalog({ plans, versions, enforcement, source: "database" }), process.env);
};

/** Reads the catalog now, at most one read at a time. A failure keeps what is loaded. */
export const refreshPlanCatalog = (): Promise<void> => {
  if (!postgresEnabled()) return Promise.resolve();
  inflight ??= (async () => {
    try {
      loaded = await readCatalog();
      installPlanCatalog(loaded);
      loadedAt = Date.now();
      nextAttemptAt = loadedAt + FRESH_FOR_MS;
    } catch (error) {
      nextAttemptAt = Date.now() + RETRY_AFTER_MS;
      console.error("Plan catalog read error: keeping the last loaded plans.", error instanceof Error ? error.message : "unknown");
    } finally {
      inflight = null;
    }
  })();
  return inflight;
};

/** The catalog every check reads, right now, with no I/O. */
export const currentPlanCatalog = (env: NodeJS.ProcessEnv = process.env): PlanCatalog => resolveCatalog(env);

/** The catalog, refreshed if it is due: waits only when it has never been read, otherwise refreshes
    in the background and answers with what is loaded. */
export const planCatalog = async (env: NodeJS.ProcessEnv = process.env): Promise<PlanCatalog> => {
  if (Date.now() >= nextAttemptAt) {
    const refresh = refreshPlanCatalog();
    if (!loaded) await refresh;
  }
  return currentPlanCatalog(env);
};

/** Makes the next read go to the database (staff publishing a plan, phase 2b). */
export const invalidatePlanCatalog = (): void => {
  nextAttemptAt = 0;
};

/** For tests: forget the loaded catalog. */
export const resetPlanCatalogForTests = (): void => {
  loaded = null;
  installPlanCatalog(null);
  loadedAt = 0;
  nextAttemptAt = 0;
};
