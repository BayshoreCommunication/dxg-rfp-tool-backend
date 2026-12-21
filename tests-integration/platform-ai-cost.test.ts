// Platform AI cost's read (subscriptions phase 5f) against the real database, under the API's own
// role: one organization's provider attempts by UTC day, model and feature, and nothing of another
// organization's; and the platform model prices.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import { Pool } from "pg";
import { closePostgres } from "../config/postgres";
import { postgresAttemptCosts } from "../src/modules/billing/infrastructure/postgresPlatformAiCost";
import { TEST_APP_ROLE_URL, TEST_POSTGRES_URL } from "./env";
import { ensureAppRole, ensureMigrated, ensureServices, randomMongoId, seedTenant, type Tenant } from "./setup";

let admin: Pool;
let a: Tenant;
let b: Tenant;
const MODEL = `cost-test-${randomMongoId().slice(0, 8)}`;
const NOW = new Date();
const DAY = 86_400_000;
const today = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate()));

const attempt = (tenant: Tenant, state: string, input: number, output: number, at: Date, runType = "proposal_draft") => {
  const run = crypto.randomUUID();
  return admin.query(
    `INSERT INTO rfpilot.ai_provider_attempts(id, organization_id, run_type, run_id, attempt_number, attempt_fingerprint, state, provider, model, operation, input_tokens, output_tokens, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $6, 'openai', $7, 'generateFromEvidence', $8, $9, $10, $10)`,
    [crypto.randomUUID(), tenant.organizationId, runType, run, `${runType}:${run}:1`, state, MODEL, input, output, at],
  );
};

before(async () => {
  await ensureServices();
  ensureMigrated();
  admin = new Pool({ connectionString: TEST_POSTGRES_URL, max: 2 });
  await ensureAppRole(admin);
  await closePostgres();
  process.env.POSTGRES_URL = TEST_POSTGRES_URL;
  a = await seedTenant("Cost A");
  b = await seedTenant("Cost B");
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  await admin.query(
    `INSERT INTO rfpilot.ai_model_prices(id, provider, model, input_micros_per_million, output_micros_per_million, effective_from)
     VALUES ($1, 'openai', $2, 3000000, 15000000, '2026-01-01T00:00:00Z')`,
    [crypto.randomUUID(), MODEL],
  );
  await attempt(a, "succeeded", 1000, 100, new Date(today.getTime() + 60_000));
  await attempt(a, "failed", 500, 0, new Date(today.getTime() + 120_000));
  await attempt(a, "succeeded", 10, 1, new Date(today.getTime() - 2 * DAY), "proposal_context");
  await attempt(a, "succeeded", 9999, 9999, new Date(today.getTime() - 40 * DAY)); // before the window
  await attempt(b, "succeeded", 7777, 7777, new Date(today.getTime() + 60_000));
});

after(async () => {
  await admin.end();
  await closePostgres();
});

test("one organization's attempts by UTC day, model and feature, under its own tenant, with the prices", async () => {
  const read = await postgresAttemptCosts.of(a.organizationMongoId, { from: new Date(today.getTime() - 29 * DAY), to: new Date(NOW.getTime() + 5 * 60_000) });
  const mine = read.groups.filter((g) => g.model === MODEL).map((g) => [g.day, g.feature, g.attempts, g.succeeded, g.inputTokens, g.outputTokens]).sort();
  assert.deepEqual(mine, [
    [new Date(today.getTime() - 2 * DAY).toISOString().slice(0, 10), "proposal_context", 1, 1, 10, 1],
    [today.toISOString().slice(0, 10), "proposal_draft", 2, 1, 1500, 100],
  ].sort());
  assert.deepEqual(read.prices.filter((p) => p.model === MODEL).map((p) => [p.inputMicrosPerMillion, p.outputMicrosPerMillion]), [[3_000_000, 15_000_000]]);
  assert.deepEqual(await postgresAttemptCosts.of(randomMongoId(), { from: today, to: NOW }), { groups: [], prices: [] });
});
