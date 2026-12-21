"use strict";
// Subscriptions phase 5e: the staff billing alerts (GET /api/v1/admin/billing/alerts).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createBillingAlerts, BILLING_ALERTS_AUDIT, MAX_ORGANIZATIONS, spikeOf } = require("../src/modules/billing/application/billingAlerts");
const { createBillingController } = require("../controller/billingController");
const { builtInCatalog } = require("../src/modules/entitlements/domain/planCatalog");

const root = path.join(__dirname, "..");
const NOW = new Date("2026-12-14T12:00:00Z");
const STAFF = { adminId: "64b7f0c2a1b2c3d4e5f60702", organizationId: "64b7f0c2a1b2c3d4e5f60799", role: "admin", accountType: "admin", correlationId: "c" };

const catalog = () => {
  const base = builtInCatalog({});
  const features = base.plans.get("free_trial").features;
  const plan = (key, name, sortOrder) => ({
    key, name, version: 2, visibility: "public", sortOrder, retired: false, allowancePeriod: "monthly",
    limits: { proposals: 10, aiCredits: 500, seats: 5, teams: 2 }, features,
  });
  return { ...base, plans: new Map([...base.plans, ["starter", plan("starter", "Starter", 1)], ["euro", plan("euro", "Euro", 2)]]) };
};

let serial = 0;
const org = (plan, subscription = null, extra = {}) => {
  serial += 1;
  return { id: `64b7f0c2a1b2c3d4e5f6${String(serial).padStart(4, "0")}`, name: `Org ${serial}`, kind: "customer", plan, planVersion: 2, subscription, ...extra };
};
const paying = (interval = "month") => ({ status: "active", interval, pastDueSince: null });

/** Days of credits: { "2026-12-13": 500, ... }; a baseline spread over the 30 days before yesterday. */
const daysOf = (map, baselinePerDay = 0) => {
  const days = [];
  for (let i = 1; i <= 30; i += 1) {
    const day = new Date(Date.UTC(2026, 11, 13) - i * 86_400_000).toISOString().slice(0, 10);
    if (baselinePerDay) days.push({ day, credits: baselinePerDay });
  }
  for (const [day, credits] of Object.entries(map)) days.push({ day, credits });
  return days;
};

const setup = (organizations, { signals = {}, costs = {}, reconciliations = [], failing = [] } = {}) => {
  const audit = [];
  const reads = [];
  const alerts = createBillingAlerts({
    async organizations(afterId, limit) {
      reads.push(["organizations", afterId]);
      const start = afterId ? organizations.findIndex((o) => o.id === afterId) + 1 : 0;
      return organizations.slice(start, start + limit);
    },
    signals: {
      async of(id, window) {
        reads.push(["signals", id, window.from.toISOString(), window.stuckBefore.toISOString()]);
        if (failing.includes(id)) throw Object.assign(new Error("down"), { code: "ECONNREFUSED" });
        return signals[id] ?? { days: [], stuckWebhooks: { count: 0, oldest: null } };
      },
    },
    async cost(id, window) {
      reads.push(["cost", id, window.from.toISOString()]);
      return costs[id] ?? { costMicros: 0, floorMicros: 0, credits: 0, unpricedModels: [] };
    },
    async reconciliations(since, limit) {
      reads.push(["reconciliations", since.toISOString(), limit]);
      return { changes: reconciliations, truncated: reconciliations.length > 1 };
    },
    prices: {
      async pricedVersion(key) {
        return {
          starter: { status: "published", currency: "usd", amounts: { month: 4900, year: 46_800 } },
          euro: { status: "published", currency: "eur", amounts: { month: 4900 } },
        }[key] ?? null;
      },
    },
    catalog: async () => catalog(),
    audit: { async append(event) { audit.push(event); } },
    now: () => NOW,
  });
  return { alerts, audit, reads };
};

test("spikes: a day at five times the 30-day average and at least 100 credits, the larger of yesterday and today", async () => {
  const steady = org("starter", paying());
  const spiking = org("starter", paying());
  const small = org("starter", paying());
  const fresh = org("free_trial");
  const { alerts } = setup([steady, spiking, small, fresh], {
    signals: {
      [steady.id]: { days: daysOf({ "2026-12-13": 140 }, 40), stuckWebhooks: { count: 0, oldest: null } },
      [spiking.id]: { days: daysOf({ "2026-12-13": 300, "2026-12-14": 450 }, 40), stuckWebhooks: { count: 0, oldest: null } },
      [small.id]: { days: daysOf({ "2026-12-14": 99 }), stuckWebhooks: { count: 0, oldest: null } },
      [fresh.id]: { days: daysOf({ "2026-12-14": 120 }), stuckWebhooks: { count: 0, oldest: null } },
    },
  });
  const result = await alerts(STAFF);
  const spikes = result.alerts.filter((a) => a.kind === "usage_spike");
  assert.deepEqual(spikes.map((a) => [a.organizationId, a.day, a.credits, a.baselineCredits, a.dailyAverage]), [
    [spiking.id, "2026-12-14", 450, 1200, 40],
    [fresh.id, "2026-12-14", 120, 0, 0],
  ]);
  assert.equal(spikeOf(199, 40), false);
  assert.equal(spikeOf(200, 40), true);
});

test("cost: above the monthly list price when paying, above $10 when not; a price in another currency isn't compared", async () => {
  const over = org("starter", paying());
  const yearly = org("starter", paying("year"));
  const under = org("starter", paying());
  const free = org("free_trial");
  const euro = org("euro", paying());
  const idle = org("starter", paying());
  const used = { days: daysOf({ "2026-12-02": 10 }), stuckWebhooks: { count: 0, oldest: null } };
  const { alerts, reads } = setup([over, yearly, under, free, euro, idle], {
    signals: { [over.id]: used, [yearly.id]: used, [under.id]: used, [free.id]: used, [euro.id]: used },
    costs: {
      [over.id]: { costMicros: 49_010_000, floorMicros: 49_010_000, credits: 10, unpricedModels: [] },
      // 46,800 a year is 3,900 a month: $39.
      [yearly.id]: { costMicros: null, floorMicros: 40_000_000, credits: 10, unpricedModels: ["m"] },
      [under.id]: { costMicros: 49_000_000, floorMicros: 49_000_000, credits: 10, unpricedModels: [] },
      [free.id]: { costMicros: 10_000_001, floorMicros: 10_000_001, credits: 10, unpricedModels: [] },
      [euro.id]: { costMicros: 99_000_000, floorMicros: 99_000_000, credits: 10, unpricedModels: [] },
    },
  });
  const result = await alerts(STAFF);
  assert.deepEqual(result.alerts.filter((a) => a.kind === "ai_cost_over_revenue").map((a) => [a.organizationId, a.costMicros, a.costComplete, a.revenueMonthlyCents, a.interval, a.month]), [
    [over.id, 49_010_000, true, 4900, "month", "2026-12"],
    [yearly.id, 40_000_000, false, 3900, "year", "2026-12"],
    [free.id, 10_000_001, true, null, null, "2026-12"],
  ]);
  assert.equal(result.costNotCompared, 1);
  // Cost is read only where AI was used this month, and never for the currency it can't compare.
  assert.deepEqual(reads.filter((r) => r[0] === "cost").map((r) => r[1]).sort(), [over.id, yearly.id, under.id, free.id].sort());
  assert.ok(reads.filter((r) => r[0] === "cost").every((r) => r[2] === "2026-12-01T00:00:00.000Z"));
});

test("webhooks and reconciliation: stuck events per organization, and the plan changes the nightly check made", async () => {
  const a = org("starter", paying());
  const b = org("starter", paying());
  const { alerts, reads } = setup([a, b], {
    signals: { [a.id]: { days: [], stuckWebhooks: { count: 2, oldest: new Date("2026-12-14T09:00:00Z") } } },
    reconciliations: [{ organizationId: b.id, at: new Date("2026-12-10T03:00:00Z"), fromPlan: "starter", toPlan: "free_trial" }, { organizationId: "64b7f0c2a1b2c3d4e5f69999", at: new Date("2026-12-09T03:00:00Z"), fromPlan: null, toPlan: "starter" }],
  });
  const result = await alerts(STAFF);
  assert.deepEqual(result.alerts.filter((x) => x.kind === "webhook_stuck"), [{ kind: "webhook_stuck", organizationId: a.id, name: a.name, count: 2, oldestReceivedAt: "2026-12-14T09:00:00.000Z" }]);
  assert.deepEqual(result.alerts.filter((x) => x.kind === "reconciliation_change").map((x) => [x.organizationId, x.name, x.fromPlan, x.toPlan, x.fromPlanName, x.toPlanName]), [
    [b.id, b.name, "starter", "free_trial", "Starter", catalog().plans.get("free_trial").name],
    ["64b7f0c2a1b2c3d4e5f69999", null, null, "starter", null, "Starter"],
  ]);
  assert.deepEqual(result.reconciliations, { limit: 200, truncated: true });
  assert.deepEqual(result.counts, { usage_spike: 0, ai_cost_over_revenue: 0, webhook_stuck: 1, reconciliation_change: 2 });
  // Webhooks count as stuck 15 minutes after they came in; the window reaches back past the month.
  const signal = reads.find((r) => r[0] === "signals");
  assert.equal(signal[3], "2026-12-14T11:45:00.000Z");
  assert.equal(signal[2], "2026-11-13T00:00:00.000Z");
  assert.deepEqual(reads.find((r) => r[0] === "reconciliations"), ["reconciliations", "2026-11-14T00:00:00.000Z", 200]);
});

test("staff only, recorded once in the staff organization before anything is read; legacy holdings skipped; failures counted", async () => {
  const a = org("starter", paying());
  const legacy = org(null, null, { kind: "legacy_holding" });
  const broken = org("starter", paying());
  const t = setup([a, legacy, broken], { failing: [broken.id] });
  await assert.rejects(t.alerts({ ...STAFF, accountType: "planner" }), { code: "FORBIDDEN" });
  assert.deepEqual(t.reads, []);
  assert.equal(t.audit.length, 0);
  const result = await t.alerts(STAFF);
  assert.equal(t.audit.length, 1);
  assert.deepEqual({ ...t.audit[0] }, {
    organizationId: STAFF.organizationId, actorUserId: STAFF.adminId, action: BILLING_ALERTS_AUDIT.read, targetType: "platform",
    targetId: "billing_alerts", decision: "allowed", reason: "billing_alerts", correlationId: "c", metadata: { agentAccountType: "admin" },
  });
  assert.equal(t.reads.some((r) => r[1] === legacy.id), false);
  assert.deepEqual(result.organizations, { checked: 2, truncated: false, failed: 1 });
  // A failed audit write fails the read before anything is read.
  const failingAudit = createBillingAlerts({ ...{}, organizations: async () => { throw new Error("read"); }, signals: { of: async () => ({}) }, cost: async () => ({}), reconciliations: async () => [], prices: { pricedVersion: async () => null }, catalog: async () => catalog(), audit: { async append() { throw new Error("audit down"); } } });
  await assert.rejects(failingAudit(STAFF), /audit down/);
});

test("checks at most the first 1,000 active organizations and says when there were more", async () => {
  const many = Array.from({ length: MAX_ORGANIZATIONS + 5 }, () => org("free_trial"));
  const { alerts } = setup(many);
  const result = await alerts(STAFF);
  assert.deepEqual(result.organizations, { checked: MAX_ORGANIZATIONS, truncated: true, failed: 0 });
});

test("the route: staff-only GET with its own limit; the controller answers 500 for our own failure", async () => {
  const source = fs.readFileSync(path.join(root, "routes/adminPlanCatalogRoute.ts"), "utf8");
  assert.match(source, /router\.get\("\/admin\/billing\/alerts", authenticate, staffOnly, alertReads, billingController\.alerts\);/);
  assert.match(source, /name: "billing-alerts-read",\s+limit: 30,/);
  const send = () => { const res = { statusCode: 0, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } }; return res; };
  const user = { userId: STAFF.adminId, organizationId: STAFF.organizationId, role: "admin", accountType: "admin" };
  const broken = createBillingController(undefined, undefined, undefined, undefined, async () => { throw new Error("mongodb://secret"); });
  const res = send();
  await broken.alerts({ user }, res);
  assert.deepEqual([res.statusCode, res.body], [500, { success: false, code: "BILLING_ALERTS_ERROR", message: "Request failed" }]);
  const ok = createBillingController(undefined, undefined, undefined, undefined, async () => ({ alerts: [] }));
  const good = send();
  await ok.alerts({ user }, good);
  assert.deepEqual([good.statusCode, good.body], [200, { success: true, data: { alerts: [] } }]);
});
