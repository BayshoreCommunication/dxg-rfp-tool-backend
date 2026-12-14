// Plan catalog (migration 068): tenants read the published plans and change none of them, a
// published version can't change, and the API loads the seeded plans exactly as code defined them.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Pool } from "pg";
import { closePostgres, postgresPool } from "../config/postgres";
import { builtInCatalog } from "../src/modules/entitlements/domain/planCatalog";
import { planCatalog, resetPlanCatalogForTests } from "../src/modules/entitlements/infrastructure/postgresPlanCatalog";
import { TEST_APP_ROLE_URL } from "./env";
import { ensureAppRole, ensureMigrated, ensureServices, seedTenant, type Tenant } from "./setup";

let appPool: Pool;
let tenant: Tenant;

const asTenant = async <T>(run: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>) => Promise<T>) => {
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.organization_id',$1,true)", [tenant.organizationId]);
    return await run((sql, params) => client.query(sql, params as unknown[]));
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
};

before(async () => {
  await ensureServices();
  ensureMigrated();
  await ensureAppRole();
  appPool = new Pool({ connectionString: TEST_APP_ROLE_URL, max: 2 });
  tenant = await seedTenant("Plan catalog");
});

after(async () => {
  await appPool?.end();
  await closePostgres();
});

test("the API loads the published plans, matching the built-in plans exactly", async () => {
  resetPlanCatalogForTests();
  const catalog = await planCatalog({});
  assert.equal(catalog.source, "database");
  // Drafts and monthly plans are not loaded; plans other suites publish under their own keys may be.
  for (const key of ["starter", "professional", "business", "enterprise"]) assert.equal(catalog.plans.has(key), false, key);
  const builtIn = builtInCatalog({});
  for (const key of ["free_trial", "full_access"]) assert.deepEqual(catalog.plans.get(key), builtIn.plans.get(key), key);
  resetPlanCatalogForTests();
});

test("a tenant reads the catalog and can't add, change or remove any of it", async () => {
  const seen = await asTenant((q) => q("SELECT key FROM rfpilot.plans ORDER BY sort_order"));
  for (const key of ["free_trial", "full_access", "starter", "professional", "business", "enterprise"]) {
    assert.ok(seen.rows.some((row) => row.key === key), key);
  }
  const versions = await asTenant((q) => q("SELECT count(*)::int AS n FROM rfpilot.plan_versions"));
  assert.ok(Number(versions.rows[0].n) >= 6);
  await assert.rejects(asTenant((q) => q(
    "INSERT INTO rfpilot.plans(id,key,name,visibility) VALUES (gen_random_uuid(),'sneaky','Sneaky','public')",
  )), /row-level security|permission denied/);
  await assert.rejects(asTenant((q) => q(
    "INSERT INTO rfpilot.plans(id,organization_id,key,name,visibility) VALUES (gen_random_uuid(),$1,'mine','Mine','public')",
    [tenant.organizationId],
  )), /row-level security|permission denied|check constraint/);
  const updated = await asTenant((q) => q("UPDATE rfpilot.plan_versions SET limits = '{\"proposals\":null}' WHERE status = 'draft'")).catch((error: Error) => error);
  assert.ok(updated instanceof Error ? /permission denied|row-level security/.test(updated.message) : updated.rowCount === 0);
  const removed = await asTenant((q) => q("DELETE FROM rfpilot.plans WHERE key = 'starter'")).catch((error: Error) => error);
  assert.ok(removed instanceof Error ? /permission denied|row-level security/.test(removed.message) : removed.rowCount === 0);
});

test("a published version never changes, even for the table owner; a draft can", async () => {
  const client = await postgresPool().connect();
  try {
    await client.query("BEGIN");
    await assert.rejects(
      client.query("UPDATE rfpilot.plan_versions SET limits = '{\"proposals\":null}' WHERE id = '01930000-0000-7000-8000-000000000201'"),
      /is published and cannot change/,
    );
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    await assert.rejects(
      client.query("DELETE FROM rfpilot.plan_versions WHERE id = '01930000-0000-7000-8000-000000000202'"),
      /is published and cannot change/,
    );
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    await assert.rejects(client.query("UPDATE rfpilot.plans SET key = 'free' WHERE key = 'free_trial'"), /cannot be renamed or removed/);
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    // Since 071 the Stripe price table refers to plan_versions, so the foreign key refuses first.
    await assert.rejects(client.query("TRUNCATE rfpilot.plan_versions"), /cannot be truncated|cannot truncate a table referenced in a foreign key/);
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    const retired = await client.query("UPDATE rfpilot.plans SET retired_at = now() WHERE key = 'starter'");
    assert.equal(retired.rowCount, 1);
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    const draft = await client.query("UPDATE rfpilot.plan_versions SET price_monthly_cents = 9900 WHERE id = '01930000-0000-7000-8000-000000000203'");
    assert.equal(draft.rowCount, 1);
    // An unknown status or a published version without a publish time is refused.
    await assert.rejects(client.query(
      "INSERT INTO rfpilot.plan_versions(id,plan_id,version,status,allowance_period,limits,features) VALUES (gen_random_uuid(),'01930000-0000-7000-8000-000000000103',2,'published','monthly','{}','{}')",
    ), /check constraint/);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
});
