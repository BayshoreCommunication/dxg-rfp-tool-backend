const test = require("node:test");
const assert = require("node:assert/strict");

const {
  PlanFeatureLockedError,
  PlanLimitReachedError,
  canCreateProposal,
  entitlementsOf,
  hasFeature,
  planIdOf,
} = require("../src/modules/entitlements/domain/plans");
const { builtInCatalog } = require("../src/modules/entitlements/domain/planCatalog");
const freeTrialOf = (env) => {
  const plan = builtInCatalog(env).plans.get("free_trial");
  return { proposalLimit: plan.limits.proposals, features: { vendorResponses: plan.features.vendorResponses, proposalIntelligence: plan.features.proposalIntelligence } };
};
const {
  VENDOR_RESPONSES_CLOSED_BODY,
  createGetEntitlements,
  createRequirePlanFeature,
  createRequirePlanFeatureUnless,
  createRequireVendorPortalOpen,
  respondIfPlanError,
} = require("../src/modules/entitlements/http/planGate");

// ORG-601: the plan table, the two entitlement decisions, the route gate, and a guard that every
// vendor-response read and every RFP intelligence route carries the gate.

const free = (proposalsCreated = 0) => ({ kind: "customer", plan: "free_trial", proposalsCreated });
const full = (proposalsCreated = 0) => ({ kind: "customer", plan: "full_access", proposalsCreated });

test("the free trial allows two RFPs and locks both features", () => {
  assert.deepEqual(freeTrialOf({}), { proposalLimit: 2, features: { vendorResponses: false, proposalIntelligence: false } });
  assert.equal(canCreateProposal(free(0), {}), true);
  assert.equal(canCreateProposal(free(1), {}), true);
  assert.equal(canCreateProposal(free(2), {}), false);
  assert.equal(canCreateProposal(free(7), {}), false);
  assert.equal(hasFeature(free(), "vendorResponses", {}), false);
  assert.equal(hasFeature(free(), "proposalIntelligence", {}), false);
});

test("full access has no RFP limit and both features", () => {
  assert.equal(canCreateProposal(full(5000), {}), true);
  assert.equal(hasFeature(full(), "vendorResponses", {}), true);
  assert.equal(hasFeature(full(), "proposalIntelligence", {}), true);
});

test("legacy holding tenants are exempt whatever their plan says", () => {
  const holding = { kind: "legacy_holding", plan: "free_trial", proposalsCreated: 40 };
  assert.equal(canCreateProposal(holding, {}), true);
  assert.equal(hasFeature(holding, "vendorResponses", {}), true);
  assert.equal(hasFeature(holding, "proposalIntelligence", {}), true);
  assert.deepEqual(entitlementsOf(holding, {}).proposals, { created: 40, limit: null, remaining: null, canCreate: true });
  assert.equal(entitlementsOf(holding, {}).exempt, true);
});

test("an absent or unknown plan is held to the free trial", () => {
  for (const organization of [{}, { plan: null }, { plan: "enterprise" }, { plan: "FULL_ACCESS" }, { kind: "customer", plan: 7 }]) {
    assert.equal(planIdOf(organization), "free_trial");
    assert.equal(hasFeature(organization, "vendorResponses", {}), false);
    assert.equal(canCreateProposal({ ...organization, proposalsCreated: 2 }, {}), false);
  }
  // A row written before the counter existed has used nothing.
  assert.equal(canCreateProposal({ plan: "free_trial" }, {}), true);
});

test("the free-trial limit is configurable and a bad value fails loudly", () => {
  assert.equal(freeTrialOf({ PLAN_FREE_TRIAL_PROPOSAL_LIMIT: "5" }).proposalLimit, 5);
  assert.equal(freeTrialOf({ PLAN_FREE_TRIAL_PROPOSAL_LIMIT: " " }).proposalLimit, 2);
  assert.equal(canCreateProposal(free(4), { PLAN_FREE_TRIAL_PROPOSAL_LIMIT: "5" }), true);
  assert.equal(canCreateProposal(free(0), { PLAN_FREE_TRIAL_PROPOSAL_LIMIT: "0" }), false);
  for (const bad of ["-1", "two", "2.5", "1e3"]) {
    assert.throws(() => builtInCatalog({ PLAN_FREE_TRIAL_PROPOSAL_LIMIT: bad }), /PLAN_FREE_TRIAL_PROPOSAL_LIMIT/);
  }
});

test("the entitlement summary reports usage against the limit", () => {
  assert.deepEqual(entitlementsOf(free(1), {}), {
    plan: "free_trial",
    exempt: false,
    proposals: { created: 1, limit: 2, remaining: 1, canCreate: true },
    features: { vendorResponses: false, proposalIntelligence: false },
  });
  assert.deepEqual(entitlementsOf(free(3), {}).proposals, { created: 3, limit: 2, remaining: 0, canCreate: false });
  assert.deepEqual(entitlementsOf(full(9), {}).proposals, { created: 9, limit: null, remaining: null, canCreate: true });
});

test("plan errors say proposal, never RFP, and carry distinct codes", () => {
  const limit = new PlanLimitReachedError("free_trial", 2, 2);
  assert.equal(limit.code, "PLAN_LIMIT_REACHED");
  assert.equal(limit.status, 403);
  assert.match(limit.message, /2 proposals/);
  assert.match(new PlanLimitReachedError("free_trial", 1, 1).message, /1 proposal and/);
  assert.match(new PlanFeatureLockedError("free_trial", "proposalIntelligence").message, /^Proposal intelligence isn't included/);
  for (const feature of ["vendorResponses", "proposalIntelligence"]) {
    const locked = new PlanFeatureLockedError("free_trial", feature);
    assert.equal(locked.code, "PLAN_FEATURE_LOCKED");
    assert.doesNotMatch(`${locked.message}${limit.message}`, /(?<![A-Za-z0-9_])RFP(?:s|'s|’s)?(?![A-Za-z0-9_])/);
  }
});

const fakeResponse = () => {
  const res = { statusCode: 0, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};
const run = async (gate, req) => {
  const res = fakeResponse();
  let nexted = false;
  let nextError;
  await gate(req, res, (error) => { nexted = true; nextError = error; });
  return { res, nexted, nextError };
};

test("the route gate refuses a locked feature with PLAN_FEATURE_LOCKED and lets an unlocked one through", async () => {
  const asked = [];
  const organizations = { free: free(), full: full() };
  const gateFor = createRequirePlanFeature(async (id) => { asked.push(id); return organizations[id] ?? null; });

  const locked = await run(gateFor("vendorResponses"), { user: { organizationId: "free" }, params: { id: "full" }, query: { organizationId: "full" }, body: { organizationId: "full" } });
  assert.equal(locked.nexted, false);
  assert.equal(locked.res.statusCode, 403);
  assert.deepEqual(locked.res.body, {
    success: false, code: "PLAN_FEATURE_LOCKED", status: 403,
    title: "Vendor responses aren't included in your plan. Contact us to upgrade.",
    message: "Vendor responses aren't included in your plan. Contact us to upgrade.",
    plan: "free_trial", feature: "vendorResponses",
  });
  // Only the session's organization is ever looked up, whatever the request names.
  assert.deepEqual(asked, ["free"]);

  const open = await run(gateFor("vendorResponses", "proposalIntelligence"), { user: { organizationId: "full" } });
  assert.equal(open.nexted, true);
  assert.equal(open.nextError, undefined);
  assert.equal(open.res.statusCode, 0);
});

test("a gate needing several features names the first one that is locked", async () => {
  const gateFor = createRequirePlanFeature(async () => free());
  const gate = gateFor("vendorResponses", "proposalIntelligence");
  assert.deepEqual(gate.planFeatures, ["vendorResponses", "proposalIntelligence"]);
  assert.equal((await run(gate, { user: { organizationId: "x" } })).res.body.feature, "vendorResponses");
});

test("the gate fails closed without a session organization, an organization, or a working lookup", async () => {
  const gateFor = createRequirePlanFeature(async (id) => { if (id === "boom") throw new Error("mongo down"); return null; });
  const anonymous = await run(gateFor("proposalIntelligence"), {});
  assert.equal(anonymous.res.statusCode, 401);
  assert.equal(anonymous.nexted, false);
  const missing = await run(gateFor("proposalIntelligence"), { user: { organizationId: "gone" } });
  assert.equal(missing.res.statusCode, 403);
  assert.equal(missing.nexted, false);
  const failed = await run(gateFor("proposalIntelligence"), { user: { organizationId: "boom" } });
  assert.equal(failed.nexted, true);
  assert.match(String(failed.nextError), /mongo down/);
});

test("respondIfPlanError answers plan refusals only", () => {
  const res = fakeResponse();
  assert.equal(respondIfPlanError(res, new Error("other")), false);
  assert.equal(res.statusCode, 0);
  assert.equal(respondIfPlanError(res, new PlanLimitReachedError("free_trial", 2, 2)), true);
  assert.equal(res.statusCode, 403);
  assert.deepEqual({ code: res.body.code, plan: res.body.plan, limit: res.body.limit, created: res.body.created }, { code: "PLAN_LIMIT_REACHED", plan: "free_trial", limit: 2, created: 2 });
});

test("the entitlements endpoint reports the session organization's plan", async () => {
  const read = createGetEntitlements(async (id) => (id === "org" ? free(2) : null));
  const found = fakeResponse();
  await read({ user: { organizationId: "org" } }, found);
  assert.equal(found.statusCode, 200);
  assert.deepEqual(found.body.data.proposals, { created: 2, limit: 2, remaining: 0, canCreate: false });
  const missing = fakeResponse();
  await read({ user: { organizationId: "other" } }, missing);
  assert.equal(missing.statusCode, 404);
});

// ── Route guard ──────────────────────────────────────────────────────────────────────────────
// Every route of these routers is listed with the plan features it must require. A route added
// later fails this test until it is classified, so a new read can't ship ungated by accident.

const featuresOf = (route) => {
  const gates = route.stack.map((layer) => layer.handle.planFeatures).filter(Boolean);
  const portal = route.stack.map((layer) => layer.handle.portalFeatures).filter(Boolean);
  if (portal.length) return `portal:${portal.flat().sort().join("+")}`;
  return gates.flat().sort().join("+") || "open";
};
const routesOf = (modulePath) =>
  require(modulePath).default.stack
    .filter((layer) => layer.route)
    .flatMap((layer) => Object.keys(layer.route.methods).map((method) => [`${method.toUpperCase()} ${layer.route.path}`, featuresOf(layer.route), layer.route]));

const INTELLIGENCE_ROUTERS = ["requirementRegistry", "evidenceExtraction", "vendorIntelligence", "evaluationEngine", "comparisonOrchestration"];

test("every RFP intelligence route requires the proposalIntelligence feature", () => {
  let count = 0;
  for (const name of INTELLIGENCE_ROUTERS) {
    for (const [route, features] of routesOf(`../routes/${name}Route`)) {
      assert.match(route, /\/proposals\/:proposalId\/intelligence\//, route);
      assert.equal(features, "proposalIntelligence", `${name}: ${route}`);
      count++;
    }
  }
  assert.equal(count, 48);
});

test("vendor analysis needs both features", () => {
  const routes = routesOf("../routes/vendorAnalysisRoute");
  assert.equal(routes.length, 4);
  for (const [route, features] of routes) assert.equal(features, "proposalIntelligence+vendorResponses", route);
});

test("every vendor-response route is classified: the portal, sending, reads and export are gated", () => {
  const classified = Object.fromEntries(routesOf("../routes/vendorResponseRoute").map(([route, features]) => [route, features]));
  assert.deepEqual(classified, {
    // The vendor's own submission flow, by grant: closed for an organization without the feature.
    "GET /workspace": "portal:vendorResponses",
    "GET /receipt/:versionId": "portal:vendorResponses",
    "POST /drafts": "portal:vendorResponses",
    "GET /drafts/:draftId": "portal:vendorResponses",
    "PATCH /drafts/:draftId": "portal:vendorResponses",
    "POST /drafts/:draftId/finalize": "portal:vendorResponses",
    "POST /drafts/:draftId/documents": "portal:vendorResponses",
    "DELETE /drafts/:draftId/documents/:documentId": "portal:vendorResponses",
    "DELETE /drafts/:draftId": "portal:vendorResponses",
    "POST /:submissionId/revision-drafts": "portal:vendorResponses",
    // Every way of asking a vendor for a response.
    "POST /questionnaires/publish": "vendorResponses",
    "PATCH /questionnaires/capability": "vendorResponses",
    "POST /manual": "vendorResponses",
    // Removing stored data by id.
    "DELETE /": "open",
    "DELETE /:id": "open",
    // Reads and export.
    "GET /": "vendorResponses",
    "GET /proposals": "vendorResponses",
    "GET /:id/submission-detail": "vendorResponses",
    "GET /:id/submission-export": "vendorResponses",
    "GET /:id": "vendorResponses",
    "PATCH /:id/read": "vendorResponses",
  });
});

// 2026-12-01: a free-trial organization cannot ask a vendor for a response by any route.
test("vendor invitation emails and vendor links need the feature; question emails and view links do not", () => {
  const email = Object.fromEntries(routesOf("../routes/emailRoute").map(([route, features]) => [route, features]));
  assert.equal(email["POST /send"], "sendToVendors+vendorResponses");
  const links = Object.fromEntries(routesOf("../routes/publicAccessRoute").map(([route, features]) => [route, features]));
  assert.deepEqual(links, { "POST /": "vendorResponses", "DELETE /:id": "open" });
});

test("a conditional gate checks the plan only for requests that use the feature", async () => {
  const asked = [];
  const gate = createRequirePlanFeatureUnless(async (id) => { asked.push(id); return free(); })(
    (req) => req.body?.kind === "question",
    "vendorResponses",
  );
  assert.deepEqual(gate.planFeatures, ["vendorResponses"]);
  const question = await run(gate, { user: { organizationId: "free" }, body: { kind: "question" } });
  assert.equal(question.nexted, true);
  assert.deepEqual(asked, []);
  const invitation = await run(gate, { user: { organizationId: "free" }, body: {} });
  assert.equal(invitation.nexted, false);
  assert.equal(invitation.res.statusCode, 403);
  assert.equal(invitation.res.body.code, "PLAN_FEATURE_LOCKED");
  assert.equal(invitation.res.body.feature, "vendorResponses");
});

test("the vendor portal is closed for a live vendor link of an organization without vendor responses, and reopens on upgrade", async () => {
  const organizations = { org: free() };
  // Only live vendor:submit links resolve; a view link, revoked, expired or used-up link is null.
  const liveVendorLinks = { "free-link": "org" };
  const looked = [];
  const gate = createRequireVendorPortalOpen(
    async (id) => organizations[id] ?? null,
    async (req) => { looked.push(req.query.accessGrant); return liveVendorLinks[req.query.accessGrant] ?? null; },
  );
  assert.deepEqual(gate.portalFeatures, ["vendorResponses"]);

  const closed = await run(gate, { query: { accessGrant: "free-link" } });
  assert.equal(closed.nexted, false);
  assert.equal(closed.res.statusCode, 403);
  assert.deepEqual(closed.res.body, VENDOR_RESPONSES_CLOSED_BODY);
  // The vendor is not told about plans.
  assert.doesNotMatch(JSON.stringify(closed.res.body), /plan|upgrade/i);

  organizations.org = full();
  assert.equal((await run(gate, { query: { accessGrant: "free-link" } })).nexted, true);

  // A dead or view-only link, no link, or an inactive organization is left to the grant check,
  // which answers it the same way whatever the plan.
  organizations.org = free();
  assert.equal((await run(gate, { query: { accessGrant: "revoked-or-view-link" } })).nexted, true);
  assert.equal((await run(gate, { query: {} })).nexted, true);
  delete organizations.org;
  assert.equal((await run(gate, { query: { accessGrant: "free-link" } })).nexted, true);

  // A signed-in member passes through without any link lookup (the grant check skips them too).
  looked.length = 0;
  const member = await run(gate, { user: { organizationId: "org" }, query: { accessGrant: "free-link" } });
  assert.equal(member.nexted, true);
  assert.deepEqual(looked, []);
});

test("the proposal read a vendor link opens carries the portal gate before its grant check", () => {
  const route = routesOf("../routes/proposalsRoute").find(([name]) => name === "GET /:id");
  const handlers = route[2].stack.map((layer) => layer.handle);
  const portalAt = handlers.findIndex((handle) => handle.portalFeatures);
  const grantAt = handlers.findIndex((handle) => String(handle).includes("validateAndConsume"));
  assert.ok(portalAt >= 0 && portalAt < grantAt);
});

test("the vendor portal gate runs before the grant check, so a closed link spends no use", () => {
  let checked = 0;
  for (const [route, features, definition] of routesOf("../routes/vendorResponseRoute")) {
    if (!features.startsWith("portal:")) continue;
    const handlers = definition.stack.map((layer) => layer.handle);
    const portalAt = handlers.findIndex((handle) => handle.portalFeatures);
    const grantAt = handlers.findIndex((handle) => String(handle).includes("validateAndConsume"));
    assert.ok(grantAt >= 0, `${route}: no grant check found`);
    assert.ok(portalAt >= 0 && portalAt < grantAt, `${route}: the portal gate must run before the grant check`);
    checked++;
  }
  assert.equal(checked, 10);
});

// ORG-407: the audit log is part of every plan, the free trial included.
test("every audit log route is classified as open on every plan", () => {
  assert.deepEqual(Object.fromEntries(routesOf("../routes/auditLogRoute").map(([route, features]) => [route, features])), {
    "GET /organization/audit-events": "open",
    "GET /organization/audit-events/filters": "open",
    "GET /organization/audit-events/export": "open",
  });
});

test("the gate runs after authentication and authorization on every gated route", () => {
  for (const name of [...INTELLIGENCE_ROUTERS, "vendorAnalysis", "vendorResponse", "email", "publicAccess"]) {
    for (const [route, features, definition] of routesOf(`../routes/${name}Route`)) {
      if (features === "open" || features.startsWith("portal:")) continue;
      const handlers = definition.stack.map((layer) => layer.handle);
      const gateAt = handlers.findIndex((handle) => handle.planFeatures);
      const authAt = handlers.findIndex((handle) => handle === require("../middleware/auth").authenticate);
      assert.ok(authAt >= 0 && authAt < gateAt, `${name}: ${route} gates before authenticating`);
      assert.ok(gateAt < handlers.length - 1, `${name}: ${route} gates after its handler`);
    }
  }
});

// ORG-604: templates are not a plan feature, so no template route carries a feature gate. Starting
// an RFP from a template is limited by the RFP slot instead (createOwned), and its controller
// answers the refusal with respondIfPlanError.
test("every template route is classified: open, with the RFP limit on create-from-template", () => {
  const classified = Object.fromEntries(routesOf("../routes/proposalTemplatesRoute").map(([route, features]) => [route, features]));
  assert.deepEqual(classified, {
    "GET /proposal-templates": "open",
    "POST /proposal-templates": "open",
    "GET /proposal-templates/:templateId": "open",
    "PATCH /proposal-templates/:templateId": "open",
    "POST /proposal-templates/:templateId/publish": "open",
    "POST /proposal-templates/:templateId/unpublish": "open",
    "POST /proposal-templates/:templateId/archive": "open",
    "POST /proposal-templates/:templateId/restore": "open",
    "POST /proposal-templates/:templateId/proposals": "open",
  });
  const fs = require("node:fs");
  const path = require("node:path");
  const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  assert.match(read("controller/proposalTemplatesController.ts"), /respondIfPlanError\(res, error\)/);
  // The RFP is inserted by the proposals module's createOwned, which takes the plan slot.
  const author = read("src/modules/proposals/application/authorOwnedProposal.ts");
  const fromTemplate = author.slice(author.indexOf("export const createCreateProposalFromTemplate"));
  assert.match(fromTemplate, /dependencies\.proposals\.createOwned\(/);
});
