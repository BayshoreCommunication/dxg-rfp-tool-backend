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
import { lockAiRun, recordAiAttemptUsage, recordProposalCreated, reservedCredits, withOrganizationTenant } from "../src/modules/usageMetering/usageLedger";
import mongoose from "mongoose";
import OrganizationMembership from "../modal/organizationMembershipModel";
import User from "../modal/userModel";
import { organizationUsageSource } from "../src/modules/usageMetering/organizationUsageSource";
import { TEST_APP_ROLE_URL } from "./env";
import { connectMongo, disconnectMongo, ensureAppRole, ensureMigrated, ensureServices, randomMongoId, seedTenant, type Tenant } from "./setup";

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
  await disconnectMongo().catch(() => undefined);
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
  // The recorded events charge exactly what the read-time summary works out.
  assert.equal(data.balances.reduce((sum, balance) => sum + balance.creditsConsumed, 0), 33);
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

const eventsOf = async (tenant: Tenant) =>
  (await postgresPool().query(
    "SELECT event_type, feature, member_external_user_id, quantity, credits, credit_rule_id, source_ref FROM rfpilot.usage_events WHERE organization_id=$1 ORDER BY created_at, id",
    [tenant.organizationId],
  )).rows;
const balanceOf = async (tenant: Tenant) =>
  (await postgresPool().query(
    "SELECT coalesce(sum(proposals_created),0)::int proposals, coalesce(sum(credits_consumed),0)::int consumed, coalesce(sum(credits_adjusted),0)::int adjusted FROM rfpilot.usage_balances WHERE organization_id=$1",
    [tenant.organizationId],
  )).rows[0];

test("a succeeded call is charged once per run, held while in flight, and a failed call costs nothing", async () => {
  const c = await seedTenant("Usage C");
  const ctx = { runType: "conversation_chat" as const, runId: crypto.randomUUID(), organizationId: c.organizationId, actorUserMongoId: c.actorUserMongoId };
  const call = { provider: "openai", model: "usage-test-model", operation: "generateFromEvidence" as const };
  const first = await beginProviderAttempt(ctx, call);
  assert.equal(await withOrganizationTenant(c.organizationMongoId, (client, id) => reservedCredits(client, id)), 10, "the run price is held");
  await completeProviderAttempt(ctx, first.id, { state: "failed", errorCode: "timeout" });
  assert.equal(await withOrganizationTenant(c.organizationMongoId, (client, id) => reservedCredits(client, id)), 0, "a settled call holds nothing");
  assert.equal((await eventsOf(c)).length, 0, "a failed call is not usage");
  const second = await beginProviderAttempt(ctx, call);
  await completeProviderAttempt(ctx, second.id, { state: "succeeded", inputTokens: 900, outputTokens: 100 });
  const third = await beginProviderAttempt(ctx, call);
  const held = await postgresPool().query("SELECT reserved_credits FROM rfpilot.ai_provider_attempts WHERE id=$1", [third.id]);
  assert.equal(held.rows[0].reserved_credits, 0, "a charged run holds nothing more");
  await completeProviderAttempt(ctx, third.id, { state: "succeeded", inputTokens: 50, outputTokens: 50 });
  const events = await eventsOf(c);
  assert.deepEqual(events.map((e) => [e.event_type, e.feature, e.member_external_user_id, Number(e.quantity), e.credits]), [
    ["ai_run", "conversation_chat", c.actorUserMongoId, 1000, 10],
    ["ai_run", "conversation_chat", c.actorUserMongoId, 100, 0],
  ]);
  assert.ok(events.every((e) => e.credit_rule_id === "01930000-0000-7000-8000-000000000001"));
  assert.deepEqual(await balanceOf(c), { proposals: 0, consumed: 10, adjusted: 0 });
  // Completing the same attempt again records nothing new.
  await completeProviderAttempt(ctx, third.id, { state: "succeeded", inputTokens: 50, outputTokens: 50 });
  assert.equal((await eventsOf(c)).length, 2);
});

test("token-priced attempts add up to the run's whole-credit price, and the backfill charges a missed attempt the same way", async () => {
  const d = await seedTenant("Usage D");
  const ctx = { runType: "proposal_draft" as const, runId: crypto.randomUUID(), organizationId: d.organizationId, actorUserMongoId: d.actorUserMongoId };
  const call = { provider: "openai", model: "usage-test-model", operation: "generateFromEvidence" as const };
  for (const tokens of [700, 700]) {
    const attempt = await beginProviderAttempt(ctx, call);
    await completeProviderAttempt(ctx, attempt.id, { state: "succeeded", inputTokens: tokens, outputTokens: 0 });
  }
  // An attempt that succeeded without an event, as before the usage ledger existed.
  const missed = crypto.randomUUID();
  await postgresPool().query(
    `INSERT INTO rfpilot.ai_provider_attempts(id,organization_id,run_type,run_id,attempt_number,attempt_fingerprint,state,provider,model,operation,input_tokens,output_tokens)
     VALUES($1,$2,'proposal_draft',$3,3,$4,'succeeded','openai','usage-test-model','generateFromEvidence',700,0)`,
    [missed, d.organizationId, ctx.runId, `proposal_draft:${ctx.runId}:3`],
  );
  const recorded = await withOrganizationTenant(d.organizationMongoId, async (client, organizationId) => {
    await lockAiRun(client, "proposal_draft", ctx.runId);
    return recordAiAttemptUsage(client, { organizationId, feature: "proposal_draft", runId: ctx.runId, attemptId: missed });
  });
  assert.equal(recorded, true);
  // 2,100 tokens at 1 credit per 1,000, rounded up per run: 3 credits however they split.
  assert.deepEqual((await eventsOf(d)).map((e) => e.credits), [1, 1, 1]);
  assert.deepEqual(await balanceOf(d), { proposals: 0, consumed: 3, adjusted: 0 });
});

test("proposals and staff adjustments are recorded once per source, and balances match the events", async () => {
  const e = await seedTenant("Usage E");
  const proposal = randomMongoId();
  const created = new Date();
  assert.equal(await recordProposalCreated({ organizationMongoId: e.organizationMongoId, proposalMongoId: proposal, memberUserMongoId: e.actorUserMongoId, createdAt: created }), true);
  assert.equal(await recordProposalCreated({ organizationMongoId: e.organizationMongoId, proposalMongoId: proposal, memberUserMongoId: e.actorUserMongoId, createdAt: created }), false);
  const adjustment = { organizationMongoId: e.organizationMongoId, credits: -250, note: "Refund", staffUserMongoId: randomMongoId(), idempotencyKey: "adj-integration-1", at: new Date() };
  assert.equal(await postgresUsageRepository.adjust(adjustment), true);
  assert.equal(await postgresUsageRepository.adjust(adjustment), false);
  assert.deepEqual(await balanceOf(e), { proposals: 1, consumed: 0, adjusted: -250 });
  const sums = await postgresPool().query(
    `SELECT b.organization_id FROM rfpilot.usage_balances b
      LEFT JOIN (SELECT organization_id, period_start,
                        count(*) FILTER (WHERE event_type='proposal_created') p,
                        coalesce(sum(credits) FILTER (WHERE event_type='ai_run'),0) c,
                        coalesce(sum(credits) FILTER (WHERE event_type='staff_adjustment'),0) a
                   FROM rfpilot.usage_events GROUP BY 1,2) e USING (organization_id, period_start)
      WHERE b.proposals_created <> coalesce(e.p,0) OR b.credits_consumed <> coalesce(e.c,0) OR b.credits_adjusted <> coalesce(e.a,0)`,
  );
  assert.deepEqual(sums.rows, [], "every balance equals the sum of its events");
});

test("usage events are append-only, and a tenant can neither read nor write another organization's usage", async () => {
  const f = await seedTenant("Usage F");
  const g = await seedTenant("Usage G");
  await recordProposalCreated({ organizationMongoId: g.organizationMongoId, proposalMongoId: randomMongoId(), memberUserMongoId: null, createdAt: new Date() });
  await assert.rejects(postgresPool().query("UPDATE rfpilot.usage_events SET credits=0 WHERE organization_id=$1", [g.organizationId]), /append-only/);
  await assert.rejects(postgresPool().query("DELETE FROM rfpilot.usage_events WHERE organization_id=$1", [g.organizationId]), /append-only/);
  await asTenant(f, async (q) => {
    assert.equal((await q("SELECT 1 FROM rfpilot.usage_events WHERE organization_id=$1", [g.organizationId])).rows.length, 0);
    assert.equal((await q("SELECT 1 FROM rfpilot.usage_balances WHERE organization_id=$1", [g.organizationId])).rows.length, 0);
  });
  await assert.rejects(asTenant(f, (q) => q(
    "INSERT INTO rfpilot.usage_events(id,organization_id,event_type,quantity,credits,period_start,source_ref,occurred_at) VALUES($1,$2,'proposal_created',1,0,date_trunc('month',now())::date,'proposal:x',now())",
    [crypto.randomUUID(), g.organizationId],
  )), /row-level security/);
});

test("a run or proposal a tenant move took to another organization is not charged there again", async () => {
  const from = await seedTenant("Usage Move From");
  const to = await seedTenant("Usage Move To");
  const call = { provider: "openai", model: "usage-test-model", operation: "generateFromEvidence" as const };
  const runId = crypto.randomUUID();
  const before = { runType: "conversation_chat" as const, runId, organizationId: from.organizationId, actorUserMongoId: from.actorUserMongoId };
  const first = await beginProviderAttempt(before, call);
  await completeProviderAttempt(before, first.id, { state: "succeeded", inputTokens: 100, outputTokens: 100 });
  const proposal = randomMongoId();
  await recordProposalCreated({ organizationMongoId: from.organizationMongoId, proposalMongoId: proposal, memberUserMongoId: null, createdAt: new Date() });
  // What the tenant move does to the attempt: it follows its run; usage events stay.
  await postgresPool().query("UPDATE rfpilot.ai_provider_attempts SET organization_id=$2 WHERE run_id=$1", [runId, to.organizationId]);
  const after = { ...before, organizationId: to.organizationId };
  const retry = await beginProviderAttempt(after, call);
  await completeProviderAttempt(after, retry.id, { state: "succeeded", inputTokens: 100, outputTokens: 100 });
  assert.equal(await recordProposalCreated({ organizationMongoId: to.organizationMongoId, proposalMongoId: proposal, memberUserMongoId: null, createdAt: new Date() }), false);
  assert.deepEqual(await balanceOf(from), { proposals: 1, consumed: 10, adjusted: 0 });
  assert.deepEqual(await balanceOf(to), { proposals: 0, consumed: 0, adjusted: 0 });
});

test("phase 4b: the usage page reads only its own organization's events, and names only its own members", async () => {
  const h = await seedTenant("Usage H");
  const other = await seedTenant("Usage I");
  const member = randomMongoId();
  const outsider = randomMongoId();
  await recordProposalCreated({ organizationMongoId: h.organizationMongoId, proposalMongoId: randomMongoId(), memberUserMongoId: member, createdAt: new Date() });
  await recordProposalCreated({ organizationMongoId: h.organizationMongoId, proposalMongoId: randomMongoId(), memberUserMongoId: outsider, createdAt: new Date() });
  await recordProposalCreated({ organizationMongoId: other.organizationMongoId, proposalMongoId: randomMongoId(), memberUserMongoId: member, createdAt: new Date() });
  const month = new Date().toISOString().slice(0, 7);
  const next = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
  const rows = await organizationUsageSource.rows(h.organizationMongoId, month, next);
  assert.deepEqual(rows.filter((row) => row.eventType === "proposal_created").map((row) => [row.memberUserMongoId, row.events]).sort(),
    [[member, 1], [outsider, 1]].sort(), "B's proposal by the same person isn't counted here");

  await connectMongo();
  const id = (value: string) => new mongoose.Types.ObjectId(value);
  await User.collection.insertMany([
    { _id: id(member), name: "Usage Member", email: `usage-${member}@example.com` },
    { _id: id(outsider), name: "Someone Else", email: `usage-${outsider}@example.com` },
  ]);
  await OrganizationMembership.collection.insertMany([
    { organizationId: id(h.organizationMongoId), userId: id(member), roles: ["planner"], status: "removed" },
    { organizationId: id(other.organizationMongoId), userId: id(outsider), roles: ["planner"], status: "active" },
  ]);
  const people = await organizationUsageSource.members(h.organizationMongoId, [member, outsider]);
  assert.deepEqual(people.get(member), { name: "Usage Member", email: `usage-${member}@example.com`, active: false }, "a former member is still named");
  assert.equal(people.has(outsider), false, "a member of another organization is never named here");
});
