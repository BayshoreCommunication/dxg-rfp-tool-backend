"use strict";
// Subscriptions phase 5a: the admin billing overview (GET /api/v1/admin/billing/overview).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { createBillingOverview } = require("../src/modules/billing/application/billingOverview");
const { createBillingController } = require("../controller/billingController");
const { builtInCatalog } = require("../src/modules/entitlements/domain/planCatalog");

const root = path.join(__dirname, "..");
const NOW = new Date("2026-12-14T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const STAFF = { adminId: "64b7f0c2a1b2c3d4e5f60702", organizationId: "64b7f0c2a1b2c3d4e5f60799", role: "admin", accountType: "admin", correlationId: "c" };

const catalog = () => {
  const base = builtInCatalog({});
  const features = base.plans.get("free_trial").features;
  const plan = (key, name, sortOrder) => ({
    key, name, version: 2, visibility: "public", sortOrder, retired: false, allowancePeriod: "monthly",
    limits: { proposals: 10, aiCredits: 500, seats: 5, teams: 2 }, features,
  });
  return { ...base, plans: new Map([...base.plans, ["starter", plan("starter", "Starter", 1)], ["pro", plan("pro", "Pro", 2)]]) };
};

let serial = 0;
const org = (plan, subscription = null, extra = {}) => {
  serial += 1;
  return { id: `64b7f0c2a1b2c3d4e5f6${String(serial).padStart(4, "0")}`, name: `Org ${serial}`, kind: "customer", plan, planVersion: plan === "free_trial" || plan === null ? 1 : 2, subscription, ...extra };
};
const sub = (status, interval = "month", pastDueSince = null) => ({ status, interval, pastDueSince });

const setup = (organizations, changes = [], options = {}) => {
  const reads = [];
  const overview = createBillingOverview({
    source: {
      async organizations(afterId, limit) {
        reads.push(["organizations", afterId, limit]);
        const start = afterId ? organizations.findIndex((o) => o.id === afterId) + 1 : 0;
        return organizations.slice(start, start + limit);
      },
      async planChanges(since, limit) {
        reads.push(["planChanges", since.toISOString(), limit]);
        return { changes, truncated: options.truncated ?? false };
      },
    },
    prices: {
      async pricedVersion(key, version) {
        reads.push(["pricedVersion", key, version]);
        return {
          starter: { name: "Starter", status: "published", currency: "usd", amounts: { month: 4900, year: 49_200 } },
          pro: { name: "Pro", status: "published", currency: "USD", amounts: { month: 9900 } },
        }[key] ?? null;
      },
    },
    settings: { async graceDays() { return 7; } },
    catalog: async () => catalog(),
    now: () => NOW,
  });
  return { overview, reads };
};

test("organizations by plan; MRR and ARR at list price, yearly as a twelfth; unpriced and unpaid ones counted apart", async () => {
  const { overview, reads } = setup([
    org("starter", sub("active")),
    org("starter", sub("active", "year")),
    org("pro", sub("trialing")),
    org("pro", sub("active", "year")), // Pro has no yearly price: unpriced
    org("starter", sub("canceled")),   // ended: not paying
    org("free_trial"),
    org(null),
    org("starter", null, { kind: "legacy_holding" }),
  ]);
  const result = await overview(STAFF);
  assert.equal(result.month, "2026-12");
  assert.deepEqual(result.organizations, {
    total: 8, exempt: 1,
    byPlan: [
      { key: "free_trial", name: "Free trial", organizations: 2, subscribed: 0 },
      { key: "starter", name: "Starter", organizations: 3, subscribed: 2 },
      { key: "pro", name: "Pro", organizations: 2, subscribed: 2 },
    ],
  });
  assert.deepEqual(result.revenue, {
    byCurrency: [{ currency: "usd", mrrCents: 4900 + 4100 + 9900, arrCents: (4900 + 4100 + 9900) * 12, subscriptions: 3 }],
    subscriptions: { month: 2, year: 1 },
    unpriced: 1,
  });
  assert.equal(reads.filter(([name]) => name === "pricedVersion").length, 2, "each plan version's prices are read once");
  assert.deepEqual(reads.find(([name]) => name === "planChanges"), ["planChanges", "2026-12-01T00:00:00.000Z", 10_000]);
});

test("failed payments: in the grace period with its end date, soonest first; past it counted; past due keeps paying until then", async () => {
  const early = new Date(NOW.getTime() - 5 * DAY);
  const late = new Date(NOW.getTime() - 1 * DAY);
  const { overview } = setup([
    org("pro", sub("past_due", "month", late), { name: "Late Ltd" }),
    org("starter", sub("past_due", "month", early), { name: "Early Inc" }),
    org("free_trial", sub("past_due", "month", new Date(NOW.getTime() - 9 * DAY))),
  ]);
  const { payments, revenue } = await overview(STAFF);
  assert.equal(payments.graceDays, 7);
  assert.deepEqual(payments.inGrace.map((row) => [row.name, row.planName, row.graceEndsAt]), [
    ["Early Inc", "Starter", new Date(early.getTime() + 7 * DAY).toISOString()],
    ["Late Ltd", "Pro", new Date(late.getTime() + 7 * DAY).toISOString()],
  ]);
  assert.equal(payments.pastGrace, 1);
  assert.equal(payments.inGraceTotal, 2);
  assert.equal(revenue.byCurrency[0].subscriptions, 2, "a subscription in its grace period still holds its plan");
});

test("this month: new, upgrade, downgrade, cancellation, fallback after grace, staff change; a capped read says so", async () => {
  const change = (fromPlan, toPlan, source = "stripe", subscriptionStatus = "active") => ({ fromPlan, toPlan, source, subscriptionStatus });
  const { overview } = setup([], [
    change("free_trial", "starter"),
    change(null, "pro"),
    change("starter", "pro"),
    change("pro", "starter"),
    change("pro", "free_trial", "stripe", "canceled"),
    change("starter", "free_trial", "stripe", "past_due"),
    change("starter", "pro", "staff", null),
  ], { truncated: true });
  const { thisMonth } = await overview(STAFF);
  assert.deepEqual(thisMonth, { newSubscriptions: 2, upgrades: 1, downgrades: 1, cancellations: 1, fellBackAfterGrace: 1, staffChanges: 1, truncated: true });
});

test("staff only; pages through every organization", async () => {
  const many = Array.from({ length: 1203 }, () => org("free_trial"));
  const { overview, reads } = setup(many);
  await assert.rejects(overview({ ...STAFF, accountType: "planner" }), { code: "FORBIDDEN", status: 403 });
  const result = await overview(STAFF);
  assert.equal(result.organizations.total, 1203);
  assert.deepEqual(reads.filter(([name]) => name === "organizations").map(([, after]) => after), [null, many[499].id, many[999].id]);
  assert.doesNotMatch(JSON.stringify(result), /cus_|sub_|price_|@/, "no Stripe ids or contact details");
});

test("GET /admin/billing/overview: staff only, rate limited, 500 on failure, never a provider error", async () => {
  const route = fs.readFileSync(path.join(root, "routes/adminPlanCatalogRoute.ts"), "utf8");
  assert.match(route, /router\.get\("\/admin\/billing\/overview", authenticate, staffOnly, overviewReads, billingController\.overview\)/);
  const seen = [];
  const controller = createBillingController(undefined, undefined, async (staff) => {
    seen.push(staff);
    if (staff.adminId === "boom") throw new Error("mongo down");
    return { ok: true };
  });
  const app = express();
  app.get("/o", (req, res, next) => { req.user = { userId: req.query.as || STAFF.adminId, organizationId: STAFF.organizationId, role: "admin", accountType: "admin" }; next(); }, controller.overview);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const ok = await fetch(`${base}/o`);
    assert.deepEqual(await ok.json(), { success: true, data: { ok: true } });
    assert.equal(seen[0].adminId, STAFF.adminId);
    const failed = await fetch(`${base}/o?as=boom`);
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).code, "BILLING_OVERVIEW_ERROR");
  } finally {
    server.close();
  }
});
