"use strict";
// Subscriptions phase 4a: the Plan & billing page's summary (GET /api/organization/billing).
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const { createBillingSummary } = require("../src/modules/billing/application/billingSummary");
const { createBillingController } = require("../controller/billingController");
const { builtInCatalog } = require("../src/modules/entitlements/domain/planCatalog");

const ORG = "64b7f0c2a1b2c3d4e5f60718";
const NOW = new Date("2026-12-14T12:00:00Z");

const catalog = () => {
  const base = builtInCatalog({});
  const features = base.plans.get("free_trial").features;
  const plan = (key, name, sortOrder, extra = {}) => ({
    key, name, version: 2, visibility: "public", sortOrder, retired: false, allowancePeriod: "monthly",
    limits: { proposals: 10, aiCredits: 500, seats: 5, teams: 2 }, features, ...extra,
  });
  return {
    ...base,
    plans: new Map([...base.plans,
      ["starter", plan("starter", "Starter", 1)],
      ["pro", plan("pro", "Pro", 2, { limits: { proposals: null, aiCredits: 2000, seats: 20, teams: null } })],
      ["secret", plan("secret", "Secret", 3, { visibility: "hidden" })],
      ["old", plan("old", "Old", 4, { retired: true })],
    ]),
  };
};

const account = (overrides = {}) => ({
  plan: { kind: "customer", plan: "starter", planVersion: 2, proposalsCreated: 30, proposalPeriod: { key: "2026-12", count: 4 } },
  billingStatus: "active",
  subscription: { status: "active", interval: "month", currentPeriodEnd: new Date("2027-01-14T00:00:00Z"), cancelAtPeriodEnd: false, pastDueSince: null },
  hasCustomer: true, seatsUsed: 3, teamsUsed: 1,
  ...overrides,
});

const setup = (options = {}) => {
  const withEnforcement = async () => (options.enforcement ? { ...catalog(), enforcement: options.enforcement } : catalog());
  const calls = [];
  const summarize = createBillingSummary({
    accounts: {
      async load(id) { calls.push(["load", id]); return id === ORG ? (options.account === undefined ? account() : options.account) : null; },
      async credits(id, monthly) { calls.push(["credits", id, monthly]); return options.credits === undefined ? { used: 120.4, adjusted: 50 } : options.credits; },
    },
    prices: {
      async pricedVersion(key) {
        return { starter: { name: "Starter", status: "published", currency: "usd", amounts: { month: 4900, year: 49000 } }, pro: { name: "Pro", status: "published", currency: "usd", amounts: { month: 9900 } } }[key] ?? null;
      },
      async priceFor(key, version, interval) { return key === "starter" && interval === "month" ? "price_s" : null; },
    },
    settings: { async graceDays() { return 7; } },
    catalog: withEnforcement,
    gateway: () => (options.noStripe ? null : { livemode: false }),
    now: () => NOW,
  });
  return { summarize, calls };
};

test("summary: plan, this month's meters, renewal, and the public plans with what can be bought online", async () => {
  const { summarize, calls } = setup();
  const summary = await summarize({ organizationId: ORG, roles: ["owner"] });
  assert.deepEqual(summary.plan, { key: "starter", name: "Starter", allowancePeriod: "monthly" });
  assert.equal(summary.period, "2026-12");
  assert.deepEqual(summary.usage, {
    proposals: { used: 4, limit: 10, enforced: false },
    aiCredits: { used: 120, limit: 550, enforced: false },
    seats: { used: 3, limit: 5, enforced: false },
    teams: { used: 1, limit: 2, enforced: false },
  }, "every plan check is report only until staff switch it on");
  assert.deepEqual(calls.find(([name]) => name === "credits"), ["credits", ORG, true]);
  assert.deepEqual(summary.subscription, { status: "active", interval: "month", renewsAt: "2027-01-14T00:00:00.000Z", cancelsAtPeriodEnd: false, graceEndsAt: null });
  assert.deepEqual(summary.plans.map((plan) => plan.key), ["starter", "pro"], "public, not retired, not the free trial, in order");
  assert.equal(summary.plans[0].current, true);
  assert.deepEqual(summary.plans[0].prices, { month: { amountCents: 4900, currency: "usd", buyable: true }, year: { amountCents: 49000, currency: "usd", buyable: false } });
  assert.deepEqual(summary.plans[1].prices, { month: { amountCents: 9900, currency: "usd", buyable: false } });
  assert.equal(summary.canManage, true);
  assert.equal(summary.billingAvailable, true);
  assert.equal(summary.hasBillingAccount, true);
  const text = JSON.stringify(summary);
  assert.doesNotMatch(text, /cus_|sub_|price_|pi_|@/, "no Stripe ids or contact details");
});

test("summary: only the Owner may act; a past-due subscription says when its grace period ends; no Stripe means nothing is buyable", async () => {
  const { summarize } = setup({ noStripe: true, account: account({
    billingStatus: "past_due",
    subscription: { status: "past_due", interval: "year", currentPeriodEnd: null, cancelAtPeriodEnd: false, pastDueSince: new Date("2026-12-10T00:00:00Z") },
  }) });
  const admin = await summarize({ organizationId: ORG, roles: ["organization_admin"] });
  assert.equal(admin.canManage, false);
  assert.equal(admin.status, "past_due");
  assert.equal(admin.subscription.graceEndsAt, "2026-12-17T00:00:00.000Z");
  assert.equal(admin.billingAvailable, false);
  assert.ok(admin.plans.every((plan) => Object.values(plan.prices).every((price) => price.buyable === false)));
  assert.equal((await summarize({ organizationId: ORG, roles: ["dxg_admin"] })).canManage, false, "staff roles don't pay for a customer");
});

test("summary: free trial and legacy organizations; an ended subscription is not shown; unknown organization is 404", async () => {
  const trial = await setup({ credits: null, account: account({ plan: { plan: null, proposalsCreated: 1 }, billingStatus: "canceled", subscription: { status: "canceled", interval: "month", currentPeriodEnd: null, cancelAtPeriodEnd: false, pastDueSince: null }, hasCustomer: true }) })
    .summarize({ organizationId: ORG, roles: ["owner"] });
  assert.equal(trial.plan.key, "free_trial");
  assert.equal(trial.period, null);
  assert.equal(trial.subscription, null);
  assert.equal(trial.usage.proposals.used, 1);
  assert.equal(trial.usage.proposals.enforced, true, "a lifetime proposal allowance has always been enforced");
  assert.equal(trial.plans.find((plan) => plan.current), undefined);

  const legacy = await setup({ account: account({ plan: { kind: "legacy_holding", plan: "starter" }, subscription: null, hasCustomer: false }) })
    .summarize({ organizationId: ORG, roles: ["owner"] });
  assert.equal(legacy.exempt, true);
  assert.equal(legacy.canManage, false);
  assert.equal(legacy.usage.seats.limit, null);

  await assert.rejects(setup().summarize({ organizationId: "64b7f0c2a1b2c3d4e5f60799", roles: ["owner"] }), { code: "ORGANIZATION_NOT_FOUND" });
  await assert.rejects(setup().summarize({ organizationId: "not-an-id", roles: ["owner"] }), { code: "ORGANIZATION_NOT_FOUND" });
});

test("summary: each meter says whether its plan check is switched on (phase 4c)", async () => {
  const enforcement = new Map([["proposals", "report_only"], ["aiCredits", "enforce"], ["seats", "enforce"], ["teams", "report_only"]]);
  const summary = await setup({ enforcement }).summarize({ organizationId: ORG, roles: ["planner"] });
  assert.deepEqual(Object.fromEntries(Object.entries(summary.usage).map(([key, meter]) => [key, meter.enforced])),
    { proposals: false, aiCredits: true, seats: true, teams: false });
});

test("GET /billing: the session's organization only, any member, 500 not a provider error on failure", async () => {
  const seen = [];
  const controller = createBillingController(undefined, async (member) => {
    seen.push(member);
    if (member.userId === "boom") throw new Error("db down");
    return { ok: true };
  });
  const app = express();
  app.use((req, _res, next) => { req.user = { userId: req.header("x-user"), organizationId: ORG, roles: ["viewer"] }; next(); });
  app.get("/billing", controller.summary);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const ok = await fetch(`${base}/billing?organizationId=64b7f0c2a1b2c3d4e5f60799`, { headers: { "x-user": "u1" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(seen[0], { organizationId: ORG, userId: "u1", roles: ["viewer"] }, "the query string is ignored");
    const failed = await fetch(`${base}/billing`, { headers: { "x-user": "boom" } });
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).code, "BILLING_SUMMARY_ERROR");
  } finally {
    server.close();
  }
  const route = fs.readFileSync(path.join(__dirname, "..", "routes/billingRoute.ts"), "utf8");
  assert.match(route, /router\.get\("\/billing", authenticate, billingReads, billingController\.summary\);/);
});
