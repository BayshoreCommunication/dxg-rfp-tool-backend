// Plan catalog editor (migration 069): staff writes reach the catalog and rates only through the
// catalog writer's functions, which work under the API's own role subject to row-level security,
// record every change, and refuse what the catalog forbids. Organizations move between versions
// in MongoDB as publishing says. Uses its own plan keys: the seeded plans stay as other suites expect.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type mongoose from "mongoose";
import { Pool } from "pg";
import { closePostgres, postgresPool } from "../config/postgres";
import Organization from "../modal/organizationModel";
import OrganizationMembership from "../modal/organizationMembershipModel";
import { createPlanCatalogManagement } from "../src/modules/entitlements/application/managePlanCatalog";
import { FEATURE_KEYS } from "../src/modules/entitlements/domain/planCatalog";
import { proposalLimitOf } from "../src/modules/entitlements/domain/plans";
import { mongoPlanSubscribers } from "../src/modules/entitlements/infrastructure/mongoPlanSubscribers";
import { invalidatePlanCatalog, planCatalog, resetPlanCatalogForTests } from "../src/modules/entitlements/infrastructure/postgresPlanCatalog";
import { postgresPlanCatalogStore } from "../src/modules/entitlements/infrastructure/postgresPlanCatalogStore";
import { TEST_APP_ROLE_URL, TEST_POSTGRES_URL } from "./env";
import { connectMongo, disconnectMongo, ensureAppRole, ensureMigrated, ensureServices, randomMongoId } from "./setup";

const STAFF = { adminId: randomMongoId(), organizationId: randomMongoId(), role: "admin", accountType: "admin", correlationId: "intg" };
const KEY = `intg_${randomMongoId().slice(0, 10)}`;
const features = (on: boolean) => Object.fromEntries(FEATURE_KEYS.map((key) => [key, on]));
const draft = (proposals: number | null, reason: string) => ({
  allowancePeriod: "lifetime", limits: { proposals, aiCredits: 500, seats: 3, teams: 1 }, features: features(false), reason,
});
const orgIds: mongoose.Types.ObjectId[] = [];
let admin: Pool;

const management = createPlanCatalogManagement({ store: postgresPlanCatalogStore, subscribers: mongoPlanSubscribers, invalidate: invalidatePlanCatalog });

const organization = async (fields: Record<string, unknown>) => {
  const created = await Organization.create({ name: "Catalog Org", slug: `intg-cat-${randomMongoId().slice(0, 12)}`, ...fields });
  orgIds.push(created._id as mongoose.Types.ObjectId);
  return created;
};

before(async () => {
  await ensureServices();
  ensureMigrated();
  admin = new Pool({ connectionString: TEST_POSTGRES_URL, max: 2 });
  await ensureAppRole(admin);
  // The API's role, subject to row-level security, as in production: reconnect as it.
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  assert.equal((await postgresPool().query("SELECT current_user AS role")).rows[0].role, "rfpilot_app");
  await connectMongo();
});

after(async () => {
  await Organization.deleteMany({ _id: { $in: orgIds } });
  await OrganizationMembership.deleteMany({ organizationId: { $in: orgIds } });
  await disconnectMongo();
  await admin?.end();
  await closePostgres();
});

test("the API's role can't write the catalog, rates or change record directly", async () => {
  for (const sql of [
    "INSERT INTO rfpilot.plans(id,key,name,visibility) VALUES (gen_random_uuid(),'direct_write','Direct','public')",
    "INSERT INTO rfpilot.credit_rules(id,feature,unit,credits,effective_from) VALUES (gen_random_uuid(),'proposal_draft','run',0,now())",
    "INSERT INTO rfpilot.catalog_changes(action,actor_admin_id,reason) VALUES ('plan_created','" + "a".repeat(24) + "','forged')",
  ]) {
    await assert.rejects(postgresPool().query(sql), /row-level security|permission denied/, sql);
  }
  assert.equal((await postgresPool().query("SELECT count(*)::int AS n FROM rfpilot.catalog_changes")).rows[0].n, 0, "the change record is invisible to the API's role");
  await assert.rejects(postgresPool().query("SELECT rfpilot.catalog_record('plan_created',NULL,NULL,$1,'forged','{}')", ["a".repeat(24)]), /permission denied/);
});

test("only editors can call the writer functions, and the functions refuse what the API would", async () => {
  // A role that isn't an editor (any other login on the cluster): no function, no history.
  const outsider = await admin.connect();
  try {
    await outsider.query("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='intg_catalog_outsider') THEN CREATE ROLE intg_catalog_outsider NOLOGIN; END IF; END $$");
    await outsider.query("GRANT USAGE ON SCHEMA rfpilot TO intg_catalog_outsider");
    await outsider.query("SET ROLE intg_catalog_outsider");
    for (const sql of [
      "SELECT * FROM rfpilot.catalog_history(10)",
      "SELECT rfpilot.catalog_publish('free_trial',99,'now',0,'" + "a".repeat(24) + "','forged')",
      "SELECT rfpilot.catalog_record_move('free_trial',1,0,'" + "a".repeat(24) + "','forged')",
    ]) {
      await assert.rejects(outsider.query(sql), /permission denied/, sql);
    }
  } finally {
    await outsider.query("RESET ROLE").catch(() => undefined);
    outsider.release();
  }
  // The API's role is an editor, but the function checks values itself.
  const key = `${KEY}_chk`;
  await management.createPlan(STAFF, { key, name: "Checks", visibility: "hidden", sortOrder: 501, reason: "Integration checks" });
  const actor = "a".repeat(24);
  await assert.rejects(postgresPool().query(
    "SELECT rfpilot.catalog_save_draft($1,'lifetime','{\"proposals\":null}','{}',NULL,NULL,'usd',NULL,$2,'incomplete')", [key, actor],
  ), /is not set/);
  const limits = JSON.stringify({ proposals: 1, aiCredits: 0, seats: null, teams: null });
  const features = JSON.stringify({ vendorResponses: true, proposalIntelligence: true, sendToVendors: true, assistant: true, investmentGuidance: true, microsoftSso: true, support: true });
  await assert.rejects(postgresPool().query(
    "SELECT rfpilot.catalog_save_draft($1,'lifetime',$2,$3,NULL,NULL,'usd',NULL,$4,'negative')", [key, JSON.stringify({ ...JSON.parse(limits), seats: -1 }), features, actor],
  ), /whole number/);
  const saved = await postgresPool().query("SELECT rfpilot.catalog_save_draft($1,'monthly',$2,$3,NULL,NULL,'usd',NULL,$4,'monthly draft') AS v", [key, limits, features, actor]);
  // Since migration 070 a monthly version publishes (monthly allowances are counted); the free
  // trial still keeps a lifetime allowance.
  await postgresPool().query("SELECT rfpilot.catalog_publish($1,$2,'now',0,$3,'monthly')", [key, saved.rows[0].v, actor]);
  // A plan is never deleted: retire it, so later suites' plan lists don't show it.
  await postgresPool().query("SELECT rfpilot.catalog_update_plan($1,$2,'hidden',500,true,$3,'retire')", [key, "Check plan", actor]);
});

test("staff create a plan, draft, publish at renewal, and organizations stay on the version they had", async () => {
  await management.createPlan(STAFF, { key: KEY, name: "Integration plan", visibility: "hidden", sortOrder: 500, reason: "Integration test plan" });
  const first = await management.saveDraft(STAFF, KEY, draft(4, "First version"));
  assert.equal(first.version, 1);
  await management.publish(STAFF, KEY, { version: 1, mode: "now", reason: "Publish v1" });

  const early = await organization({ plan: KEY, proposalsCreated: 3 });
  const unheld = await organization({ plan: KEY, proposalsCreated: 0 });
  await Organization.updateOne({ _id: unheld._id }, { $unset: { planVersion: 1 } });
  await Organization.updateOne({ _id: early._id }, { $set: { planVersion: 1 } });

  const second = await management.saveDraft(STAFF, KEY, draft(2, "Lower the allowance"));
  assert.equal(second.version, 2);
  const preview = await management.preview(STAFF, KEY);
  assert.equal(preview.organizations.total, 2);
  assert.deepEqual(preview.overLowered, [{ key: "proposals", limit: 2, organizationsOver: 1 }]);

  const published = await management.publish(STAFF, KEY, { version: 2, mode: "at_renewal", reason: "Publish v2 at renewal" });
  assert.equal(published.held, 1, "the organization not yet held is held on v1 before v2 is published");
  const fresh = await organization({ plan: KEY, proposalsCreated: 0 });

  resetPlanCatalogForTests();
  const catalog = await planCatalog({});
  assert.equal(catalog.plans.get(KEY)?.version, 2);
  const state = async (id: unknown) => Organization.findById(id).select("plan planVersion proposalsCreated").lean();
  assert.equal(proposalLimitOf((await state(early._id))!, catalog), 4);
  assert.equal(proposalLimitOf((await state(unheld._id))!, catalog), 4);
  assert.equal(proposalLimitOf((await state(fresh._id))!, catalog), 2, "a new organization gets the latest version");

  const moved = await management.moveOrganizations(STAFF, KEY, { reason: "Move everyone to v2" });
  assert.equal(moved.moved, 2);
  assert.equal(proposalLimitOf((await state(early._id))!, catalog), 2);
});

test("published versions and plan keys can't change; drafts can be discarded; every change is recorded", async () => {
  await assert.rejects(admin.query(
    "UPDATE rfpilot.plan_versions v SET limits = '{}' FROM rfpilot.plans p WHERE p.id = v.plan_id AND p.key = $1 AND v.version = 1", [KEY],
  ), /is published and cannot change/);
  await management.saveDraft(STAFF, KEY, draft(null, "Unlimited idea"));
  await management.discardDraft(STAFF, KEY, { reason: "Not going ahead" });
  await assert.rejects(management.discardDraft(STAFF, KEY, { reason: "Again" }), (error: { code?: string }) => error.code === "NO_DRAFT");
  await management.updatePlan(STAFF, KEY, { name: "Integration plan", visibility: "hidden", sortOrder: 500, retired: true, reason: "Retire it" });

  const { changes } = await management.history(STAFF, "50");
  const mine = changes.filter((change) => change.planKey === KEY).map((change) => change.action).reverse();
  assert.deepEqual(mine, [
    "plan_created", "draft_saved", "version_published", "organizations_moved", "draft_saved", "version_published",
    "organizations_moved", "draft_saved", "draft_discarded", "plan_updated",
  ]);
  assert.ok(changes.every((change) => change.actorAdminId === STAFF.adminId || change.planKey !== KEY));
  await assert.rejects(admin.query("DELETE FROM rfpilot.catalog_changes WHERE plan_key = $1", [KEY]), /permanent record/);
});

test("rates are added from now on through the writer and never rewrite the past", async () => {
  // Dated well ahead, so suites that price usage now still see the seeded rates.
  const ahead = new Date(Date.now() + 360 * 86_400_000 + Math.floor(Math.random() * 86_400_000)).toISOString();
  const rule = await management.addCreditRule(STAFF, { feature: "proposal_draft", unit: "run", credits: 0, reserveCredits: 0, effectiveFrom: ahead, reason: "Integration rate" });
  const stored = await admin.query("SELECT organization_id, effective_from FROM rfpilot.credit_rules WHERE id = $1", [rule.id]);
  assert.equal(stored.rows[0].organization_id, null);
  await assert.rejects(postgresPool().query(
    "SELECT rfpilot.catalog_add_credit_rule('proposal_draft','run',1,now() - interval '1 day',0,NULL,$1,'backdated')", ["a".repeat(24)],
  ), /from now or later/);
  const price = await management.addModelPrice(STAFF, { provider: "openai", model: `intg-${KEY}`, inputMicrosPerMillion: 1, outputMicrosPerMillion: 2, effectiveFrom: ahead, reason: "Integration price" });
  assert.ok(price.id);
});
