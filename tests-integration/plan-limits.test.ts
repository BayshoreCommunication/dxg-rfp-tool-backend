// Plan limits, enforced (subscriptions phase 2c, migration 070). Every check runs against the real
// databases under the API's own role: report_only records what it would refuse and lets the request
// through; enforce refuses with PLAN_LIMIT_REACHED. Events stay with their organization. Uses its own
// plan key; every switch is put back to report_only afterwards.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import mongoose from "mongoose";
import { Pool } from "pg";
import { closePostgres, postgresPool } from "../config/postgres";
import Organization from "../modal/organizationModel";
import OrganizationMembership from "../modal/organizationMembershipModel";
import Team from "../modal/teamModel";
import { FEATURE_KEYS, type FeatureKey } from "../src/modules/entitlements/domain/planCatalog";
import { PlanLimitReachedError } from "../src/modules/entitlements/domain/plans";
import { claimProposalSlot } from "../src/modules/entitlements/infrastructure/mongoOrganizationEntitlements";
import { checkOrganizationLimit } from "../src/modules/entitlements/infrastructure/mongoOrganizationLimits";
import { invalidatePlanCatalog, refreshPlanCatalog, resetPlanCatalogForTests } from "../src/modules/entitlements/infrastructure/postgresPlanCatalog";
import { resetPlanLimitEventThrottleForTests } from "../src/modules/entitlements/infrastructure/postgresPlanLimitEvents";
import { postgresPlanCatalogStore } from "../src/modules/entitlements/infrastructure/postgresPlanCatalogStore";
import { beginProviderAttempt } from "../src/modules/liveAi/attemptLedger";
import { recordUsageEvent, withOrganizationTenant } from "../src/modules/usageMetering/usageLedger";
import { TEST_APP_ROLE_URL, TEST_POSTGRES_URL } from "./env";
import { connectMongo, disconnectMongo, ensureAppRole, ensureMigrated, ensureServices, randomMongoId, seedTenant, type Tenant } from "./setup";

const ACTOR = { actor: randomMongoId(), reason: "integration test" };
const KEY = `intl_${randomMongoId().slice(0, 10)}`;
const features = Object.fromEntries(FEATURE_KEYS.map((key) => [key, false])) as Record<FeatureKey, boolean>;
const orgIds: mongoose.Types.ObjectId[] = [];
let admin: Pool;
let a: Tenant;
let b: Tenant;

const setMode = async (gate: "proposals" | "aiCredits" | "seats" | "teams", mode: "report_only" | "enforce") => {
  await postgresPlanCatalogStore.setEnforcement(gate, mode, ACTOR);
  invalidatePlanCatalog();
  await refreshPlanCatalog();
};

const organization = async (tenant: Tenant) => {
  const created = await Organization.create({
    _id: new mongoose.Types.ObjectId(tenant.organizationMongoId),
    name: "Limits Org", slug: `intl-${randomMongoId().slice(0, 12)}`, plan: KEY, planVersion: 1,
  });
  orgIds.push(created._id as mongoose.Types.ObjectId);
  return created;
};

const events = async (tenant: Tenant) =>
  (await admin.query("SELECT gate, enforced, used::float AS used, allowed::float AS allowed, period FROM rfpilot.plan_limit_events WHERE organization_id = $1 ORDER BY occurred_at", [tenant.organizationId])).rows;

const inTransaction = async <T>(work: (session: mongoose.ClientSession) => Promise<T>): Promise<T> => {
  const session = await mongoose.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally {
    await session.endSession();
  }
};

before(async () => {
  await ensureServices();
  ensureMigrated();
  admin = new Pool({ connectionString: TEST_POSTGRES_URL, max: 2 });
  await ensureAppRole(admin);
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  await connectMongo();
  // A monthly plan with small limits, published through the catalog writer's functions.
  await postgresPlanCatalogStore.createPlan({ key: KEY, name: "Limits", visibility: "hidden", sortOrder: 99, ...ACTOR });
  const version = await postgresPlanCatalogStore.saveDraft(KEY, {
    allowancePeriod: "monthly", limits: { proposals: 1, aiCredits: 10, seats: 1, teams: 1 }, features,
    priceMonthlyCents: null, priceYearlyCents: null, currency: "usd", note: null, ...ACTOR,
  });
  assert.equal(version, 1);
  await postgresPlanCatalogStore.publish(KEY, 1, "at_renewal", 0, ACTOR);
  resetPlanCatalogForTests();
  await refreshPlanCatalog();
  // Seeding as the superuser pool (bypasses RLS), as setup does.
  process.env.POSTGRES_URL = TEST_POSTGRES_URL;
  await closePostgres();
  a = await seedTenant("Limits A");
  b = await seedTenant("Limits B");
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  await organization(a);
  await organization(b);
});

beforeEach(async () => {
  resetPlanLimitEventThrottleForTests();
  for (const gate of ["proposals", "aiCredits", "seats", "teams"] as const) await setMode(gate, "report_only");
});

after(async () => {
  // A plan is never deleted: retire it, so later suites' plan lists don't show it.
  await postgresPlanCatalogStore.updatePlan(KEY, { name: "Limits", visibility: "hidden", sortOrder: 99, retired: true, ...ACTOR }).catch(() => undefined);
  for (const gate of ["proposals", "aiCredits", "seats", "teams"] as const) await setMode(gate, "report_only").catch(() => undefined);
  await Organization.deleteMany({ _id: { $in: orgIds } });
  await OrganizationMembership.deleteMany({ organizationId: { $in: orgIds } });
  await Team.deleteMany({ organizationId: { $in: orgIds } });
  await disconnectMongo();
  await admin?.end();
  await closePostgres();
});

test("every switch starts report_only, and only the writer's function changes one", async () => {
  const rows = (await admin.query("SELECT gate, mode FROM rfpilot.plan_enforcement ORDER BY gate")).rows;
  assert.equal(rows.length, 9);
  assert.ok(rows.every((row) => row.mode === "report_only"));
  // The API's role reaches no row to change (row-level security), or is refused outright.
  const direct = await postgresPool().query("UPDATE rfpilot.plan_enforcement SET mode = 'enforce'").catch((error: Error) => error);
  assert.ok(direct instanceof Error ? /permission denied|row-level security/.test(direct.message) : direct.rowCount === 0);
  assert.ok((await admin.query("SELECT mode FROM rfpilot.plan_enforcement")).rows.every((row) => row.mode === "report_only"));
  await assert.rejects(admin.query("DELETE FROM rfpilot.plan_enforcement WHERE gate = 'seats'"), /fixed/);
  const changes = (await admin.query("SELECT detail FROM rfpilot.catalog_changes WHERE action = 'enforcement_changed' ORDER BY created_at DESC LIMIT 1")).rows;
  assert.ok(changes.length === 1);
});

test("a monthly proposal allowance: report_only records and counts, enforce refuses, lifetime count keeps growing", async () => {
  const id = a.organizationMongoId;
  await inTransaction((s) => claimProposalSlot(id, s));
  const over = await inTransaction((s) => claimProposalSlot(id, s));
  assert.equal(over?.gate, "proposals");
  assert.equal(over?.enforced, false);
  const stored = await Organization.findById(id).lean<{ proposalsCreated: number; proposalPeriod: { key: string; count: number } }>();
  assert.equal(stored?.proposalsCreated, 2);
  assert.equal(stored?.proposalPeriod.count, 2);
  assert.equal(stored?.proposalPeriod.key, new Date().toISOString().slice(0, 7));

  await setMode("proposals", "enforce");
  await assert.rejects(inTransaction((s) => claimProposalSlot(id, s)), (error: unknown) =>
    error instanceof PlanLimitReachedError && error.limitKey === "proposals" && error.limit === 1 && error.created === 2);
  assert.equal((await Organization.findById(id).lean<{ proposalsCreated: number }>())?.proposalsCreated, 2, "a refusal counts nothing");
});

test("a new month starts the monthly count again", async () => {
  await Organization.updateOne({ _id: b.organizationMongoId }, { $set: { proposalPeriod: { key: "2000-01", count: 99 } } });
  await setMode("proposals", "enforce");
  assert.equal(await inTransaction((s) => claimProposalSlot(b.organizationMongoId, s)), null);
  const stored = await Organization.findById(b.organizationMongoId).lean<{ proposalPeriod: { count: number } }>();
  assert.equal(stored?.proposalPeriod.count, 1);
});

test("seats: an existing member doesn't take another seat; the next one is reported, then refused", async () => {
  const organizationId = a.organizationMongoId;
  const first = randomMongoId();
  await OrganizationMembership.create({ organizationId, userId: first, roles: ["owner"], status: "active", activatedAt: new Date() });
  assert.equal(await inTransaction((session) => checkOrganizationLimit({ organizationId, key: "seats", session, exceptUserId: first })), null);
  const report = await inTransaction((session) => checkOrganizationLimit({ organizationId, key: "seats", session, exceptUserId: randomMongoId() }));
  assert.deepEqual([report?.gate, report?.enforced, report?.used, report?.allowed], ["seats", false, 1, 1]);
  await setMode("seats", "enforce");
  await assert.rejects(
    inTransaction((session) => checkOrganizationLimit({ organizationId, key: "seats", session, exceptUserId: randomMongoId() })),
    (error: unknown) => error instanceof PlanLimitReachedError && error.limitKey === "seats",
  );
});

test("two transactions racing for the last team: one commits, the other conflicts and counts again", async () => {
  await setMode("teams", "enforce");
  const organizationId = b.organizationMongoId;
  const create = (name: string) => inTransaction(async (session) => {
    await checkOrganizationLimit({ organizationId, key: "teams", session });
    await Team.create([{ organizationId, name, createdBy: randomMongoId() }], { session });
  });
  const results = await Promise.allSettled([create("Team one"), create("Team two")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(await Team.countDocuments({ organizationId }), 1);
});

test("AI credits: report_only records the overage in the attempt's transaction, enforce refuses before the provider", async () => {
  const ctx = { runType: "conversation_chat" as const, runId: crypto.randomUUID(), organizationId: a.organizationId, actorUserMongoId: a.actorUserMongoId };
  // Use up the allowance: staff take this month's 10 credits back (a recorded usage event, so
  // balances keep matching events).
  await withOrganizationTenant(a.organizationMongoId, (c, organizationId) => recordUsageEvent(c, {
    organizationId, eventType: "staff_adjustment", quantity: 1, credits: -10, sourceRef: `intl-adjust-${crypto.randomUUID()}`,
    staffUserMongoId: ACTOR.actor, note: "integration: use up the allowance", occurredAt: new Date(),
  }));
  await beginProviderAttempt(ctx, { provider: "openai", model: "limits-test", operation: "generateFromEvidence" });
  assert.ok((await events(a)).some((e) => e.gate === "aiCredits" && e.enforced === false && e.allowed === 0));

  await setMode("aiCredits", "enforce");
  const refused = { ...ctx, runId: crypto.randomUUID() };
  await assert.rejects(beginProviderAttempt(refused, { provider: "openai", model: "limits-test", operation: "generateFromEvidence" }),
    (error: unknown) => error instanceof PlanLimitReachedError && error.limitKey === "aiCredits");
  const attempts = await admin.query("SELECT count(*)::int AS n FROM rfpilot.ai_provider_attempts WHERE run_id = $1", [refused.runId]);
  assert.equal(attempts.rows[0].n, 0, "no attempt is recorded for a refused call");
  assert.ok((await events(a)).some((e) => e.gate === "aiCredits" && e.enforced === true));
});

test("limit events stay with their organization", async () => {
  const client = await postgresPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.organization_id',$1,true)", [b.organizationId]);
    const seen = await client.query("SELECT count(*)::int AS n FROM rfpilot.plan_limit_events WHERE organization_id = $1", [a.organizationId]);
    assert.equal(seen.rows[0].n, 0);
    await assert.rejects(client.query(
      "INSERT INTO rfpilot.plan_limit_events(organization_id, gate, enforced, plan_key) VALUES ($1,'seats',false,'x1')", [a.organizationId],
    ), /row-level security/);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  await assert.rejects(admin.query("DELETE FROM rfpilot.plan_limit_events WHERE organization_id = $1", [a.organizationId]), /append-only/);
});

test("a tenant reads its own organization row by its Postgres id, and no other", async () => {
  const client = await postgresPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.organization_id',$1,true)", [a.organizationId]);
    const rows = await client.query("SELECT id FROM rfpilot.organizations");
    assert.deepEqual(rows.rows.map((r) => r.id).filter((id) => id !== null && id !== undefined).filter((id) => id === b.organizationId), []);
    assert.ok(rows.rows.some((r) => r.id === a.organizationId));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
