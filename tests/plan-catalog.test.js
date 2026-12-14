const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  FEATURE_KEYS,
  LIMIT_KEYS,
  assertUsableCatalog,
  builtInCatalog,
  parseFeatures,
  parseLimits,
} = require("../src/modules/entitlements/domain/planCatalog");
const {
  canCreateProposal,
  entitlementsOf,
  hasFeature,
  installPlanCatalog,
  planIdOf,
  proposalLimitOf,
} = require("../src/modules/entitlements/domain/plans");
const { slotAvailable } = require("../src/modules/entitlements/infrastructure/mongoOrganizationEntitlements");
const { planCatalog, resetPlanCatalogForTests } = require("../src/modules/entitlements/infrastructure/postgresPlanCatalog");
const { createOrganizationPlanManagement } = require("../src/modules/entitlements/application/manageOrganizationPlans");

// Subscriptions phase 2a: plans, limits and features are catalog data; code only names them.

const root = path.join(__dirname, "..");
const migration = fs.readFileSync(path.join(root, "migrations/postgres/068_plan_catalog.up.sql"), "utf8");

const plan = (over = {}) => ({
  key: "free_trial", name: "Free trial", version: 1, visibility: "public", sortOrder: 0, retired: false, allowancePeriod: "lifetime",
  limits: parseLimits({ proposals: 2, aiCredits: 1000, seats: 2, teams: 1 }),
  features: parseFeatures({ assistant: true }),
  ...over,
});
const catalogOf = (...plans) => ({ source: "database", plans: new Map(plans.map((p) => [p.key, p])) });

test("a missing limit allows nothing, a missing feature is off, and unknown or malformed values are refused", () => {
  assert.deepEqual(parseLimits({ proposals: null }), { proposals: null, aiCredits: 0, seats: 0, teams: 0 });
  assert.deepEqual(parseFeatures({}), Object.fromEntries(FEATURE_KEYS.map((key) => [key, false])));
  assert.throws(() => parseLimits({ storage: 5 }), /unknown limit: storage/);
  assert.throws(() => parseFeatures({ teleport: true }), /unknown feature: teleport/);
  for (const bad of [-1, 1.5, "3", true]) assert.throws(() => parseLimits({ seats: bad }), /whole number/);
  assert.throws(() => parseFeatures({ support: "yes" }), /true or false/);
  assert.throws(() => parseLimits([]), /object/);
});

test("the migration seeds today's two plans exactly as the built-in plans define them", () => {
  const seeded = (id) => {
    const row = migration.split("\n").join(" ").match(new RegExp(`'${id}', '[^']+', 1, 'published', 'lifetime',\\s*'([^']+)',\\s*'([^']+)'`));
    assert.ok(row, id);
    return { limits: parseLimits(JSON.parse(row[1])), features: parseFeatures(JSON.parse(row[2])) };
  };
  const builtIn = builtInCatalog({});
  for (const [id, key] of [["01930000-0000-7000-8000-000000000201", "free_trial"], ["01930000-0000-7000-8000-000000000202", "full_access"]]) {
    const { limits, features } = seeded(id);
    assert.deepEqual(limits, builtIn.plans.get(key).limits, key);
    assert.deepEqual(features, builtIn.plans.get(key).features, key);
  }
  // The four paid plans are drafts: nobody can be put on them until staff publish them.
  assert.equal((migration.match(/'draft', 'monthly'/g) ?? []).length, 4);
  for (const value of ["FORCE ROW LEVEL SECURITY", "FOR SELECT", "plan_versions_published_immutable", "UNIQUE (plan_id, version)"]) {
    assert.ok(migration.includes(value), value);
  }
  const move = fs.readFileSync(path.join(root, "src/modules/tenancy/postgresTenantMove.ts"), "utf8");
  assert.ok(move.includes('"plans", "plan_versions"'));
});

test("every check reads the catalog: limits, features and plan names are data", () => {
  const catalog = catalogOf(
    plan({ limits: parseLimits({ proposals: 5 }) }),
    plan({ key: "team", name: "Team", limits: parseLimits({ proposals: null }), features: parseFeatures({ vendorResponses: true }) }),
  );
  const org = (planKey, proposalsCreated) => ({ kind: "customer", plan: planKey, proposalsCreated });
  assert.equal(proposalLimitOf(org("free_trial", 0), catalog), 5);
  assert.equal(canCreateProposal(org("free_trial", 4), catalog), true);
  assert.equal(canCreateProposal(org("free_trial", 5), catalog), false);
  assert.equal(planIdOf(org("team", 0), catalog), "team");
  assert.equal(canCreateProposal(org("team", 10_000), catalog), true);
  assert.equal(hasFeature(org("team", 0), "vendorResponses", catalog), true);
  assert.equal(hasFeature(org("team", 0), "proposalIntelligence", catalog), false);
  // A plan the catalog doesn't have (removed, or never published) is held to the free trial.
  assert.equal(planIdOf(org("full_access", 0), catalog), "free_trial");
  assert.equal(hasFeature(org("full_access", 0), "vendorResponses", catalog), false);
  // The customer response keeps its shape: the features the server checks today.
  assert.deepEqual(Object.keys(entitlementsOf(org("team", 1), catalog).features), ["vendorResponses", "proposalIntelligence"]);
});

test("a retired plan still applies to organizations on it", () => {
  const catalog = catalogOf(plan(), plan({ key: "legacy_team", retired: true, limits: parseLimits({ proposals: null }) }));
  assert.equal(canCreateProposal({ plan: "legacy_team", proposalsCreated: 99 }, catalog), true);
});

test("a catalog without a lifetime free trial is unusable", () => {
  assert.throws(() => assertUsableCatalog(catalogOf(plan({ key: "starter" }))), /no free_trial/);
  assert.throws(() => assertUsableCatalog(catalogOf(plan({ allowancePeriod: "monthly" }))), /lifetime/);
  assert.ok(assertUsableCatalog(builtInCatalog({})));
});

test("the proposal slot query is built from the catalog, per plan version", () => {
  const trialV1 = plan({ version: 1, limits: parseLimits({ proposals: 5 }) });
  const trialV2 = plan({ version: 2, limits: parseLimits({ proposals: 3 }) });
  const team = plan({ key: "team", limits: parseLimits({ proposals: null }) });
  const catalog = {
    source: "database",
    plans: new Map([["free_trial", trialV2], ["team", team]]),
    versions: new Map([["free_trial", new Map([[1, trialV1], [2, trialV2]])], ["team", new Map([[1, team]])]]),
  };
  const clauses = slotAvailable(catalog).$or;
  const limitOf = (clause) => clause.$expr?.$lt[1] ?? null;
  const find = (match) => clauses.find((c) => JSON.stringify({ plan: c.plan, planVersion: c.planVersion }) === JSON.stringify(match));
  assert.deepEqual(clauses[0], { kind: "legacy_holding" });
  assert.equal(limitOf(find({ plan: "free_trial", planVersion: 1 })), 5, "held on v1: v1's limit");
  assert.equal(limitOf(find({ plan: "free_trial", planVersion: 2 })), 3);
  assert.equal(limitOf(find({ plan: "free_trial", planVersion: { $nin: [1, 2] } })), 3, "not held: the latest");
  assert.equal(limitOf(find({ plan: "team", planVersion: 1 })), null, "unlimited: no count condition");
  const unknown = clauses.at(-1);
  assert.deepEqual(unknown.plan, { $nin: ["free_trial", "team"] });
  assert.equal(limitOf(unknown), 3, "unknown plans get the free trial's latest limit");
});

test("an organization held on an earlier version keeps it; others get the latest", () => {
  const v1 = plan({ version: 1, limits: parseLimits({ proposals: 5 }), features: parseFeatures({ vendorResponses: true }) });
  const v2 = plan({ version: 2, limits: parseLimits({ proposals: 2 }) });
  const catalog = { source: "database", plans: new Map([["free_trial", v2]]), versions: new Map([["free_trial", new Map([[1, v1], [2, v2]])]]) };
  assert.equal(proposalLimitOf({ plan: "free_trial", planVersion: 1 }, catalog), 5);
  assert.equal(hasFeature({ plan: "free_trial", planVersion: 1 }, "vendorResponses", catalog), true);
  assert.equal(proposalLimitOf({ plan: "free_trial" }, catalog), 2);
  assert.equal(proposalLimitOf({ plan: "free_trial", planVersion: 9 }, catalog), 2, "an unknown version is the latest");
  // A version number never carries over to another plan: an unknown plan is the free trial's latest.
  assert.equal(proposalLimitOf({ plan: "gone", planVersion: 1 }, catalog), 2);
});

test("the loaded catalog is what checks read by default; without a database the built-in plans apply", async () => {
  resetPlanCatalogForTests();
  const saved = process.env.POSTGRES_FOUNDATION_ENABLED;
  process.env.POSTGRES_FOUNDATION_ENABLED = "false";
  try {
    const catalog = await planCatalog({});
    assert.equal(catalog.source, "built_in");
    assert.deepEqual([...catalog.plans.keys()], ["free_trial", "full_access"]);
    installPlanCatalog(catalogOf(plan({ limits: parseLimits({ proposals: 9 }) })));
    assert.equal(proposalLimitOf({ plan: "free_trial" }), 9);
  } finally {
    resetPlanCatalogForTests();
    if (saved === undefined) delete process.env.POSTGRES_FOUNDATION_ENABLED;
    else process.env.POSTGRES_FOUNDATION_ENABLED = saved;
  }
  assert.equal(proposalLimitOf({ plan: "free_trial" }, {}), 2);
});

test("staff can put an organization on any published plan that isn't retired, as the catalog lists them", async () => {
  const ORG = "a".repeat(24);
  const rows = new Map([[ORG, { id: ORG, name: "Acme", slug: "acme", status: "active", kind: "customer", plan: "free_trial", proposalsCreated: 0, createdAt: new Date() }]]);
  const directory = {
    async list() { return { organizations: [...rows.values()], total: rows.size }; },
    async find(id) { return rows.get(id) ?? null; },
    async changePlan({ organizationId, plan: next }) { const row = rows.get(organizationId); row.plan = next; return { ...row }; },
    async history() { return []; },
    async staffNames() { return new Map(); },
  };
  const catalog = catalogOf(
    plan(),
    plan({ key: "team", name: "Team", sortOrder: 5, limits: parseLimits({ proposals: null }) }),
    plan({ key: "old_team", name: "Old team", sortOrder: 6, retired: true }),
  );
  const management = createOrganizationPlanManagement({ directory, isValidId: () => true, catalog: async () => catalog });
  const staff = { adminId: "s".repeat(24), organizationId: "d".repeat(24), role: "admin", accountType: "admin", correlationId: "c" };
  const listed = await management.list(staff, {});
  assert.deepEqual(listed.plans.map((p) => [p.id, p.name, p.proposalLimit]), [["free_trial", "Free trial", 2], ["team", "Team", null]]);
  await assert.rejects(management.change(staff, ORG, { plan: "old_team" }), (e) => e.code === "INVALID_PLAN" && /free_trial, team/.test(e.message));
  await assert.rejects(management.change(staff, ORG, { plan: "full_access" }), (e) => e.code === "INVALID_PLAN");
  const changed = await management.change(staff, ORG, { plan: "team" });
  assert.equal(changed.organization.plan, "team");
  assert.equal(changed.organization.proposals.limit, null);
});

test("the registry lists every limit and feature the seeds use", () => {
  for (const key of LIMIT_KEYS) assert.ok(migration.includes(`"${key}":`), key);
  for (const key of FEATURE_KEYS) assert.ok(migration.includes(`"${key}":`), key);
});

test("PLAN_FREE_TRIAL_PROPOSAL_LIMIT caps the catalog's free-trial limit and never raises it", () => {
  const { capFreeTrial } = require("../src/modules/entitlements/domain/planCatalog");
  const catalog = catalogOf(plan({ limits: parseLimits({ proposals: 2 }) }));
  assert.equal(capFreeTrial(catalog, { PLAN_FREE_TRIAL_PROPOSAL_LIMIT: "0" }).plans.get("free_trial").limits.proposals, 0);
  assert.equal(capFreeTrial(catalog, { PLAN_FREE_TRIAL_PROPOSAL_LIMIT: "5" }).plans.get("free_trial").limits.proposals, 2);
  assert.equal(capFreeTrial(catalog, {}), catalog);
  const unlimited = catalogOf(plan({ limits: parseLimits({ proposals: null }) }));
  assert.equal(capFreeTrial(unlimited, { PLAN_FREE_TRIAL_PROPOSAL_LIMIT: "3" }).plans.get("free_trial").limits.proposals, 3);
});

test("an unlimited free trial leaves unknown plans unlimited in the slot query, as the gate says", () => {
  const catalog = catalogOf(plan({ limits: parseLimits({ proposals: null }) }));
  const unknown = slotAvailable(catalog).$or.at(-1);
  assert.deepEqual(unknown, { plan: { $nin: ["free_trial"] } });
  assert.ok(slotAvailable(catalog).$or.every((clause) => !clause.$expr), "no count condition anywhere");
  assert.equal(canCreateProposal({ plan: "mystery", proposalsCreated: 50 }, catalog), true);
});

test("a plan's key never changes and plans are never removed", () => {
  for (const value of ["plans_identity_fixed", "plans_no_truncate", "plan_versions_no_truncate"]) assert.ok(migration.includes(value), value);
});
