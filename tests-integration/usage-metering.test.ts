// Usage metering (migration 066): the attempt ledger records the acting member, the usage
// repository reads one organization's runs, and the credit-rule and model-price tables are
// readable platform rows that tenants can't change.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Pool } from "pg";
import { closePostgres, postgresPool } from "../config/postgres";
import { beginProviderAttempt, completeProviderAttempt } from "../src/modules/liveAi/attemptLedger";
import { summarizeUsage } from "../src/modules/usageMetering/domain";
import { postgresUsageRepository } from "../src/modules/usageMetering/postgresUsageRepository";
import { TEST_APP_ROLE_URL } from "./env";
import { ensureAppRole, ensureMigrated, ensureServices, randomMongoId, seedTenant, type Tenant } from "./setup";

let appPool: Pool;
let a: Tenant;
let b: Tenant;

const recordRun = async (tenant: Tenant, runType: "conversation_chat" | "proposal_draft", actor: string | null, tokens: [number, number], fail = false) => {
  const ctx = { runType, runId: crypto.randomUUID(), organizationId: tenant.organizationId, actorUserMongoId: actor };
  const attempt = await beginProviderAttempt(ctx, { provider: "openai", model: "usage-test-model", operation: "generateFromEvidence" });
  await completeProviderAttempt(ctx, attempt.id, { state: fail ? "failed" : "succeeded", inputTokens: tokens[0], outputTokens: tokens[1] });
  return ctx.runId;
};

const asTenant = async <T>(tenant: Tenant, run: (q: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>) => {
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.organization_id',$1,true)", [tenant.organizationId]);
    await client.query("SELECT set_config('app.organization_mongo_id',$1,true)", [tenant.organizationMongoId]);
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
  a = await seedTenant("Usage A");
  b = await seedTenant("Usage B");
});

after(async () => {
  await appPool?.end();
  await closePostgres();
});

test("the ledger stores the acting member, drops a malformed one, and usage reads only the organization's runs", async () => {
  const bob = randomMongoId();
  await recordRun(a, "conversation_chat", a.actorUserMongoId, [800, 200]);
  await recordRun(a, "conversation_chat", bob, [500, 100]);
  await recordRun(a, "proposal_draft", a.actorUserMongoId, [2400, 600]);
  await recordRun(a, "conversation_chat", a.actorUserMongoId, [300, 0], true);
  const malformed = await recordRun(a, "conversation_chat", "not-a-mongo-id", [10, 10]);
  await recordRun(b, "conversation_chat", b.actorUserMongoId, [999, 999]);

  const stored = await postgresPool().query("SELECT requested_by_external_user_id FROM rfpilot.ai_provider_attempts WHERE run_id=$1", [malformed]);
  assert.equal(stored.rows[0].requested_by_external_user_id, null);

  const from = new Date(Date.now() - 3_600_000), to = new Date(Date.now() + 3_600_000);
  const data = await postgresUsageRepository.load({ organizationMongoId: a.organizationMongoId, from, to });
  assert.equal(data.runs.length, 5);
  assert.ok(data.runs.every((run) => run.actorUserMongoId !== b.actorUserMongoId));
  assert.ok(data.rules.some((rule) => rule.feature === "conversation_chat" && rule.unit === "run" && !rule.organizationScoped));

  const summary = summarizeUsage({ from, to, ...data });
  // Three succeeded chats at 10 credits each, plus 3,000 draft tokens at 1 credit per 1,000.
  assert.equal(summary.total.credits, 33);
  assert.equal(summary.byMember.find((m) => m.actorUserMongoId === a.actorUserMongoId)?.credits, 13);
  assert.equal(summary.byMember.find((m) => m.actorUserMongoId === bob)?.credits, 10);
  assert.deepEqual(summary.unpricedModels, ["usage-test-model"]);
});

test("tenants read platform rates and their own but can't add, change or delete any, nor see another organization's rate", async () => {
  await postgresPool().query(
    "INSERT INTO rfpilot.credit_rules(id,organization_id,feature,unit,credits,effective_from) VALUES($1,$2,'conversation_chat','run',4,now())",
    [crypto.randomUUID(), b.organizationId],
  );
  await asTenant(a, async (q) => {
    const rules = await q("SELECT organization_id FROM rfpilot.credit_rules");
    assert.ok(rules.rows.length >= 6);
    assert.ok(rules.rows.every((row) => row.organization_id === null || row.organization_id === a.organizationId));
  });
  await assert.rejects(asTenant(a, (q) => q(
    "INSERT INTO rfpilot.credit_rules(id,organization_id,feature,unit,credits,effective_from) VALUES($1,NULL,'conversation_chat','run',0,now())",
    [crypto.randomUUID()],
  )), /row-level security/);
  await assert.rejects(asTenant(a, (q) => q(
    "INSERT INTO rfpilot.credit_rules(id,organization_id,feature,unit,credits,effective_from) VALUES($1,$2,'conversation_chat','run',0,now())",
    [crypto.randomUUID(), a.organizationId],
  )), /row-level security/, "a tenant can't set its own rate");
  await assert.rejects(asTenant(a, (q) => q(
    "INSERT INTO rfpilot.ai_model_prices(id,organization_id,provider,model,input_micros_per_million,output_micros_per_million,effective_from) VALUES($1,NULL,'openai','x',0,0,now())",
    [crypto.randomUUID()],
  )), /row-level security/);
  await assert.rejects(
    postgresPool().query("UPDATE rfpilot.credit_rules SET credits=0 WHERE organization_id IS NULL"),
    /append-only/,
  );
  await assert.rejects(
    postgresPool().query("DELETE FROM rfpilot.credit_rules WHERE organization_id IS NULL"),
    /append-only/,
  );
});
