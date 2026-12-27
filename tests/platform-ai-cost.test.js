"use strict";
// Subscriptions phase 5f: platform AI cost (GET /api/v1/admin/ai-cost).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createPlatformAiCost, PLATFORM_AI_COST_AUDIT, MAX_COST_ORGANIZATIONS, priceAt } = require("../src/modules/billing/application/platformAiCost");
const { createBillingController } = require("../controller/billingController");

const root = path.join(__dirname, "..");
const NOW = new Date("2026-12-14T12:00:00Z");
const STAFF = { adminId: "64b7f0c2a1b2c3d4e5f60702", organizationId: "64b7f0c2a1b2c3d4e5f60799", role: "admin", accountType: "admin", correlationId: "c" };
let serial = 0;
const org = (extra = {}) => {
  serial += 1;
  return { id: `64b7f0c2a1b2c3d4e5f6${String(serial).padStart(4, "0")}`, name: `Org ${serial}`, kind: "customer", plan: "starter", planVersion: 1, subscription: null, ...extra };
};
// $3 in and $15 out per million tokens, then $1 and $5 from 13 December.
const PRICES = [
  { model: "claude", inputMicrosPerMillion: 3_000_000, outputMicrosPerMillion: 15_000_000, effectiveFrom: new Date("2026-01-01T00:00:00Z") },
  { model: "claude", inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 5_000_000, effectiveFrom: new Date("2026-12-13T00:00:00Z") },
];
const group = (day, model, feature, attempts, succeeded, inputTokens, outputTokens) => ({ day, model, feature, attempts, succeeded, inputTokens, outputTokens });

const setup = (organizations, data = {}, failing = []) => {
  const audit = [];
  const reads = [];
  const cost = createPlatformAiCost({
    async organizations(afterId, limit) {
      const start = afterId ? organizations.findIndex((o) => o.id === afterId) + 1 : 0;
      return organizations.slice(start, start + limit);
    },
    attempts: {
      async of(id, window) {
        reads.push([id, window.from.toISOString(), window.to.toISOString()]);
        if (failing.includes(id)) throw Object.assign(new Error("down"), { code: "ECONNREFUSED" });
        return data[id] ?? { groups: [], prices: [] };
      },
    },
    audit: { async append(event) { audit.push(event); } },
    now: () => NOW,
  });
  return { cost, audit, reads };
};

test("adds every organization's attempts by day, model and feature, costed at the price in effect that day", async () => {
  const a = org();
  const b = org({ kind: "legacy_holding" });
  const { cost, reads } = setup([a, b], {
    [a.id]: { prices: PRICES, groups: [group("2026-12-12", "claude", "proposal_draft", 3, 2, 1_000_000, 100_000), group("2026-12-14", "claude", "proposal_draft", 1, 1, 1_000_000, 0)] },
    // b has its own price for the same model: its figures are costed with it.
    [b.id]: { prices: [{ model: "claude", inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 0, effectiveFrom: new Date("2026-01-01T00:00:00Z") }], groups: [group("2026-12-14", "claude", "proposal_context", 2, 2, 500_000, 0), group("2026-12-14", "mystery", "proposal_context", 1, 0, 10, 5)] },
  }, []);
  const result = await cost(STAFF, { days: "7" });
  assert.equal(result.days, 7);
  assert.equal(result.from, "2026-12-08T00:00:00.000Z");
  assert.deepEqual(reads.map((r) => r[0]).sort(), [a.id, b.id].sort());
  // 3.0 + 1.5 (12 Dec) + 1.0 (14 Dec, new price) + 1.0 (b's own price)
  assert.deepEqual(result.total, { attempts: 7, succeeded: 5, inputTokens: 2_500_010, outputTokens: 100_005, costMicros: 6_500_000, unpricedTokens: 15 });
  assert.equal(result.byDay.length, 7);
  assert.deepEqual(result.byDay.map((d) => [d.day, d.costMicros]).filter(([, c]) => c > 0), [["2026-12-12", 4_500_000], ["2026-12-14", 2_000_000]]);
  assert.deepEqual(result.byModel.map((m) => [m.model, m.costMicros, m.unpricedTokens]), [["claude", 6_500_000, 0], ["mystery", 0, 15]]);
  assert.deepEqual(result.byFeature.map((f) => [f.feature, f.attempts]), [["proposal_draft", 4], ["proposal_context", 3]]);
  assert.deepEqual(result.unpricedModels, ["mystery"]);
  assert.equal(priceAt(PRICES, "claude", new Date("2026-12-12T23:59:59Z")).inputMicrosPerMillion, 3_000_000);
});

test("days are 7, 30 or 90 (30 by default); anything else is refused before anything is recorded", async () => {
  const t = setup([org()]);
  assert.equal((await t.cost(STAFF)).byDay.length, 30);
  assert.equal((await t.cost(STAFF, { days: 90 })).from, "2026-09-16T00:00:00.000Z");
  const before = t.audit.length;
  for (const days of ["14", "abc", 0, -7, "7.5"]) await assert.rejects(t.cost(STAFF, { days }), { code: "INVALID_AI_COST_DAYS" });
  assert.equal(t.audit.length, before);
});

test("staff only, recorded once in the staff organization before anything is read; failures counted; at most 1,000", async () => {
  const a = org();
  const broken = org();
  const t = setup([a, broken], {}, [broken.id]);
  await assert.rejects(t.cost({ ...STAFF, accountType: "planner" }), { code: "FORBIDDEN" });
  assert.deepEqual([t.audit.length, t.reads.length], [0, 0]);
  const result = await t.cost(STAFF);
  assert.deepEqual({ ...t.audit[0] }, {
    organizationId: STAFF.organizationId, actorUserId: STAFF.adminId, action: PLATFORM_AI_COST_AUDIT.read, targetType: "platform",
    targetId: "ai_cost", decision: "allowed", reason: "platform_ai_cost", correlationId: "c", metadata: { agentAccountType: "admin", days: 30 },
  });
  assert.deepEqual(result.organizations, { checked: 2, truncated: false, failed: 1 });
  const many = setup(Array.from({ length: MAX_COST_ORGANIZATIONS + 1 }, () => org()));
  assert.deepEqual((await many.cost(STAFF)).organizations, { checked: MAX_COST_ORGANIZATIONS, truncated: true, failed: 0 });
  // No organization's own figures are returned: only the platform's sums.
  assert.doesNotMatch(JSON.stringify(result), new RegExp(a.id));
});

test("the route: staff-only GET with its own limit; the controller answers 500 for our own failure and passes days", async () => {
  const source = fs.readFileSync(path.join(root, "routes/adminPlanCatalogRoute.ts"), "utf8");
  assert.match(source, /router\.get\("\/admin\/ai-cost", authenticate, staffOnly, aiCostReads, billingController\.aiCost\);/);
  assert.match(source, /name: "platform-ai-cost-read",\s+limit: 30,/);
  const res = () => ({ statusCode: 0, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  const user = { userId: STAFF.adminId, organizationId: STAFF.organizationId, role: "admin", accountType: "admin" };
  const seen = [];
  const ok = createBillingController(undefined, undefined, undefined, undefined, undefined, async (staff, query) => { seen.push(query); return { total: {} }; });
  const good = res();
  await ok.aiCost({ user, query: { days: "90" } }, good);
  assert.deepEqual([good.statusCode, seen], [200, [{ days: "90" }]]);
  const broken = createBillingController(undefined, undefined, undefined, undefined, undefined, async () => { throw new Error("postgres://secret"); });
  const bad = res();
  await broken.aiCost({ user, query: {} }, bad);
  assert.deepEqual([bad.statusCode, bad.body], [500, { success: false, code: "PLATFORM_AI_COST_ERROR", message: "Request failed" }]);
});
