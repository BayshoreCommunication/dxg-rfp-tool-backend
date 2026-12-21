const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  CatalogEditError,
  diffVersions,
  parseCreditRule,
  parseDraft,
  parseModelPrice,
  parseNewPlan,
  parsePublish,
} = require("../src/modules/entitlements/domain/planCatalogEdits");
const { createPlanCatalogManagement } = require("../src/modules/entitlements/application/managePlanCatalog");
const { FEATURE_KEYS } = require("../src/modules/entitlements/domain/planCatalog");

// Subscriptions phase 2b: staff edit the plan catalog and rates. In-memory ports; the database
// functions are proven in tests-integration/plan-catalog-editor.test.ts.

const root = path.join(__dirname, "..");
const STAFF = { adminId: "7".repeat(24), organizationId: "d".repeat(24), role: "admin", accountType: "admin", correlationId: "c" };
const NOW = new Date("2026-12-13T12:00:00.000Z");
const allFeatures = (on) => Object.fromEntries(FEATURE_KEYS.map((key) => [key, on]));
const limits = (over = {}) => ({ proposals: 2, aiCredits: 1000, seats: 2, teams: 1, ...over });
const draftBody = (over = {}) => ({
  allowancePeriod: "lifetime", limits: limits(), features: allFeatures(false), priceMonthlyCents: null, priceYearlyCents: null,
  currency: "usd", note: null, reason: "Adjust the trial", ...over,
});

const rejectsWith = (fn, code) => assert.throws(fn, (error) => error instanceof CatalogEditError && error.code === code);

test("edits are complete and bounded: every limit and feature, whole numbers, a reason", () => {
  assert.deepEqual(parseDraft(draftBody()).limits, limits());
  assert.equal(parseDraft(draftBody({ limits: limits({ seats: null }) })).limits.seats, null);
  for (const bad of [
    { limits: { proposals: 2 } },
    { limits: limits({ storage: 5 }) },
    { limits: limits({ seats: -1 }) },
    { limits: limits({ seats: 1.5 }) },
    { limits: limits({ seats: "3" }) },
    { features: { ...allFeatures(false), assistant: undefined } },
    { features: { ...allFeatures(false), teleport: true } },
    { allowancePeriod: "weekly" },
    { priceMonthlyCents: 9.5 },
    { currency: "USD" },
    { reason: "  " },
  ]) {
    rejectsWith(() => parseDraft(draftBody(bad)), "INVALID_CATALOG_EDIT");
  }
  rejectsWith(() => parseNewPlan({ key: "Pro Plan", name: "Pro", visibility: "public", sortOrder: 1, reason: "new plan" }), "INVALID_CATALOG_EDIT");
  assert.equal(parseNewPlan({ key: " pro_2 ", name: " Pro ", visibility: "hidden", sortOrder: 3, reason: "new plan" }).key, "pro_2");
  rejectsWith(() => parsePublish({ version: 2, mode: "later", reason: "go live" }), "INVALID_CATALOG_EDIT");
});

test("rates take effect from now or later, within a year, and are bounded", () => {
  const rule = parseCreditRule({ feature: "proposal_draft", unit: "run", credits: 2.5, reason: "new rate" }, NOW);
  assert.equal(rule.effectiveFrom.getTime(), NOW.getTime());
  assert.equal(rule.reserveCredits, 0);
  rejectsWith(() => parseCreditRule({ feature: "proposal_draft", unit: "run", credits: 1, effectiveFrom: "2026-12-01T00:00:00Z", reason: "backdate" }, NOW), "INVALID_CATALOG_EDIT");
  rejectsWith(() => parseCreditRule({ feature: "proposal_draft", unit: "run", credits: 1.0001, reason: "precision" }, NOW), "INVALID_CATALOG_EDIT");
  rejectsWith(() => parseCreditRule({ feature: "mining", unit: "run", credits: 1, reason: "unknown" }, NOW), "INVALID_CATALOG_EDIT");
  rejectsWith(() => parseModelPrice({ provider: "anthropic", model: "x", inputMicrosPerMillion: 1, outputMicrosPerMillion: 1, reason: "price" }, NOW), "INVALID_CATALOG_EDIT");
  rejectsWith(() => parseModelPrice({ provider: "openai", model: "gpt x", inputMicrosPerMillion: 1, outputMicrosPerMillion: 1, reason: "price" }, NOW), "INVALID_CATALOG_EDIT");
});

test("the diff names lowered limits and removed features", () => {
  const diff = diffVersions(
    { limits: limits({ seats: null }), features: { ...allFeatures(false), assistant: true } },
    { limits: limits({ seats: 5, proposals: 3 }), features: { ...allFeatures(false), support: true } },
  );
  assert.deepEqual(diff.limits, [
    { key: "proposals", from: 2, to: 3, lowered: false },
    { key: "seats", from: null, to: 5, lowered: true },
  ]);
  assert.deepEqual(diff.featuresRemoved, ["assistant"]);
  assert.deepEqual(diff.featuresAdded, ["support"]);
});

const setup = () => {
  const calls = [];
  const plans = [{
    key: "free_trial", name: "Free trial", visibility: "public", sortOrder: 0, retiredAt: null,
    versions: [
      { version: 2, status: "draft", allowancePeriod: "lifetime", limits: limits({ proposals: 1 }), features: allFeatures(false), priceMonthlyCents: null, priceYearlyCents: null, currency: "usd", note: null, publishedAt: null, createdAt: NOW },
      { version: 1, status: "published", allowancePeriod: "lifetime", limits: limits(), features: { ...allFeatures(false), assistant: true }, priceMonthlyCents: 0, priceYearlyCents: 0, currency: "usd", note: null, publishedAt: NOW, createdAt: NOW },
    ],
  }, {
    key: "starter", name: "Starter", visibility: "hidden", sortOrder: 10, retiredAt: null,
    versions: [{ version: 1, status: "draft", allowancePeriod: "monthly", limits: limits(), features: allFeatures(true), priceMonthlyCents: 9900, priceYearlyCents: 99000, currency: "usd", note: null, publishedAt: null, createdAt: NOW }],
  }];
  const state = { moveFails: false };
  const switches = ["proposals", "aiCredits", "seats", "teams", "sendToVendors", "assistant", "investmentGuidance", "microsoftSso", "support"];
  const modes = {};
  const store = {
    async plans() { return plans; },
    async creditRules() { return []; },
    async modelPrices() { return []; },
    async history() { return []; },
    async createPlan(plan) { calls.push(["createPlan", plan.key]); },
    async updatePlan(key, update) { calls.push(["updatePlan", key, update.retired]); },
    async saveDraft(key) { calls.push(["saveDraft", key]); return 2; },
    async discardDraft(key) { calls.push(["discardDraft", key]); return 2; },
    async publish(key, version, mode, held, by) { calls.push(["publish", key, version, mode, held, by.actor, by.reason]); },
    async recordMove(key, version, moved) { calls.push(["recordMove", key, version, moved]); },
    async addCreditRule() { calls.push(["addCreditRule"]); return "r1"; },
    async addModelPrice() { calls.push(["addModelPrice"]); return "p1"; },
    async enforcement() { return switches.map((gate) => ({ gate, mode: modes[gate] ?? "report_only", updatedAt: null })); },
    async setEnforcement(gate, mode, by) { calls.push(["setEnforcement", gate, mode, by.actor, by.reason]); modes[gate] = mode; },
  };
  const subscribers = {
    async counts() { return { total: 3, byVersion: [{ version: null, organizations: 2 }, { version: 1, organizations: 1 }] }; },
    async over(_plan, key) { return key === "proposals" ? 1 : null; },
    async holdUnheld(key, version) { calls.push(["holdUnheld", key, version]); return 2; },
    async moveAll(key, version) { if (state.moveFails) throw new Error("mongo down"); calls.push(["moveAll", key, version]); return 3; },
  };
  let invalidated = 0;
  const management = createPlanCatalogManagement({ store, subscribers, invalidate: () => { invalidated++; }, clock: () => NOW });
  return { management, calls, state, invalidated: () => invalidated };
};

test("only RFPilot staff with an admin account reach the editor", async () => {
  const { management, calls } = setup();
  for (const who of [{ ...STAFF, accountType: "user" }, { ...STAFF, role: "planner" }]) {
    await assert.rejects(management.read(who), (e) => e.code === "PLAN_CATALOG_FORBIDDEN" && e.status === 403);
    await assert.rejects(management.publish(who, "free_trial", { version: 2, mode: "now", reason: "go live" }), (e) => e.status === 403);
  }
  assert.deepEqual(calls, []);
});

test("the preview compares the draft with the current version and counts organizations over a lowered limit", async () => {
  const { management } = setup();
  const preview = await management.preview(STAFF, "free_trial");
  assert.equal(preview.draftVersion, 2);
  assert.equal(preview.currentVersion, 1);
  assert.deepEqual(preview.diff.featuresRemoved, ["assistant"]);
  assert.deepEqual(preview.overLowered, [{ key: "proposals", limit: 1, organizationsOver: 1 }]);
  assert.equal(preview.organizations.total, 3);
  assert.equal(preview.publishable, true);
  // Monthly allowances are counted since phase 2c, so a monthly version can be published.
  assert.equal((await management.preview(STAFF, "starter")).publishable, true);
});

test("publishing at renewal holds organizations on the current version first, then publishes", async () => {
  const { management, calls, invalidated } = setup();
  const result = await management.publish(STAFF, "free_trial", { version: 2, mode: "at_renewal", reason: "Lower the trial" });
  assert.deepEqual(calls, [["holdUnheld", "free_trial", 1], ["publish", "free_trial", 2, "at_renewal", 2, STAFF.adminId, "Lower the trial"]]);
  assert.equal(result.held, 2);
  assert.equal(result.moved, 0);
  assert.equal(invalidated(), 1);
});

test("publishing now moves every organization after publishing and records the move", async () => {
  const { management, calls } = setup();
  const result = await management.publish(STAFF, "free_trial", { version: 2, mode: "now", reason: "Lower the trial" });
  assert.deepEqual(calls.map((c) => c[0]), ["publish", "moveAll", "recordMove"]);
  assert.equal(result.moved, 3);
});

test("a failed move after publishing is reported, not hidden, and can be run again", async () => {
  const { management, state, calls } = setup();
  state.moveFails = true;
  const result = await management.publish(STAFF, "free_trial", { version: 2, mode: "now", reason: "Lower the trial" });
  assert.equal(result.moved, null);
  // The failed move is in the record too, as failed (some organizations may have moved).
  assert.deepEqual(calls.filter((c) => c[0] === "recordMove"), [["recordMove", "free_trial", 2, null]]);
  state.moveFails = true;
  await assert.rejects(management.moveOrganizations(STAFF, "free_trial", { reason: "Finish the move" }));
  state.moveFails = false;
  const again = await management.moveOrganizations(STAFF, "free_trial", { reason: "Finish the move" });
  assert.equal(again.moved, 3);
  assert.ok(calls.some((c) => c[0] === "recordMove"));
});

test("publishing refuses a stale review and an unknown plan, and leaves everything unchanged", async () => {
  const { management, calls } = setup();
  await assert.rejects(management.publish(STAFF, "free_trial", { version: 3, mode: "now", reason: "go live" }), (e) => e.code === "DRAFT_CHANGED");
  await assert.rejects(management.publish(STAFF, "nope", { version: 1, mode: "now", reason: "go live" }), (e) => e.code === "PLAN_NOT_FOUND");
  assert.deepEqual(calls, []);
});

test("the free trial can't be retired or made monthly; keys can't be reused", async () => {
  const { management, calls } = setup();
  await assert.rejects(management.updatePlan(STAFF, "free_trial", { name: "Free trial", visibility: "public", sortOrder: 0, retired: true, reason: "retire" }), (e) => e.code === "FALLBACK_PLAN_REQUIRED");
  await assert.rejects(management.saveDraft(STAFF, "free_trial", draftBody({ allowancePeriod: "monthly" })), (e) => e.code === "FALLBACK_PLAN_REQUIRED");
  await assert.rejects(management.createPlan(STAFF, { key: "starter", name: "Again", visibility: "public", sortOrder: 1, reason: "reuse" }), (e) => e.code === "PLAN_KEY_TAKEN");
  assert.deepEqual(calls, []);
});

test("every write route is staff-only and rate-limited; the store writes only through migration 069's functions", () => {
  const routes = fs.readFileSync(path.join(root, "routes/adminPlanCatalogRoute.ts"), "utf8");
  const lines = routes.split("\n").filter((line) => /^router\.(get|post|put|patch|delete)\(/.test(line));
  assert.ok(lines.length >= 11);
  for (const line of lines) {
    assert.ok(line.includes("authenticate, staffOnly"), line);
    if (!/^router\.get\(/.test(line)) assert.ok(line.includes("catalogWrites"), line);
    assert.ok(!line.includes("/admin/organizations/"), line);
  }
  const store = fs.readFileSync(path.join(root, "src/modules/entitlements/infrastructure/postgresPlanCatalogStore.ts"), "utf8");
  assert.doesNotMatch(store, /\b(INSERT|UPDATE|DELETE)\s+(INTO\s+)?rfpilot\./i, "the store never writes a table directly");
  const migration = fs.readFileSync(path.join(root, "migrations/postgres/069_plan_catalog_writes.up.sql"), "utf8");
  assert.match(migration, /CREATE ROLE rfpilot_catalog_writer NOLOGIN/);
  for (const fn of ["catalog_create_plan", "catalog_save_draft", "catalog_publish", "catalog_add_credit_rule"]) {
    assert.match(migration, new RegExp(`FUNCTION rfpilot\\.${fn}\\([^)]*\\)\\s*RETURNS [^$]*SECURITY DEFINER SET search_path = pg_catalog, pg_temp`), fn);
  }
});

test("a monthly version publishes since phase 2c", async () => {
  const { management, calls } = setup();
  await management.publish(STAFF, "starter", { version: 1, mode: "now", reason: "Monthly starter" });
  assert.equal(calls[0][0], "publish");
});

test("staff set a check's switch with a reason; the registry reports each check's mode", async () => {
  const { management, calls, invalidated } = setup();
  const before = await management.read(STAFF);
  assert.deepEqual(before.registry.limits.map((l) => [l.key, l.mode, l.enforced]), [
    ["proposals", "report_only", true], ["aiCredits", "report_only", false], ["seats", "report_only", false], ["teams", "report_only", false],
  ]);
  assert.equal(before.registry.features.find((f) => f.key === "vendorResponses").mode, "always");
  assert.equal(before.registry.features.find((f) => f.key === "assistant").mode, "report_only");
  const after = await management.setEnforcement(STAFF, "seats", { mode: "enforce", reason: "D2 decided" });
  assert.deepEqual(calls.at(-1), ["setEnforcement", "seats", "enforce", STAFF.adminId, "D2 decided"]);
  assert.equal(after.registry.limits.find((l) => l.key === "seats").enforced, true);
  assert.ok(invalidated() >= 1);
});

test("a switch change refuses an unknown check, an unknown mode, a missing reason and a non-staff caller", async () => {
  const { management, calls } = setup();
  await assert.rejects(management.setEnforcement(STAFF, "vendorResponses", { mode: "report_only", reason: "nope" }), (e) => e.code === "PLAN_NOT_FOUND");
  await assert.rejects(management.setEnforcement(STAFF, "seats", { mode: "off", reason: "nope" }), (e) => e.code === "INVALID_CATALOG_EDIT");
  await assert.rejects(management.setEnforcement(STAFF, "seats", { mode: "enforce" }));
  await assert.rejects(management.setEnforcement({ adminId: "x" }, "seats", { mode: "enforce", reason: "nope" }));
  assert.deepEqual(calls, []);
});
