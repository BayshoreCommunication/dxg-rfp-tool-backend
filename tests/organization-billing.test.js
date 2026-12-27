"use strict";
// Subscriptions phase 5c: one organization's Usage and billing tab for staff
// (GET /api/v1/admin/organizations/:organizationId/billing).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createOrganizationBilling, ORGANIZATION_BILLING_AUDIT } = require("../src/modules/billing/application/organizationBilling");

const ORG = "64b7f0c2a1b2c3d4e5f60001";
const STAFF = { adminId: "64b7f0c2a1b2c3d4e5f60702", organizationId: "64b7f0c2a1b2c3d4e5f60799", role: "admin", accountType: "admin", correlationId: "corr" };
const NOW = new Date("2026-12-14T12:00:00Z");
const totals = (credits, costMicros) => ({ runs: 1, credits, inputTokens: 10, outputTokens: 5, costMicros });

const summary = (overrides = {}) => ({
  plan: { key: "pro", name: "Pro", allowancePeriod: "monthly" }, exempt: false, status: "active",
  subscription: { status: "active", interval: "year", renewsAt: "2027-06-01T00:00:00.000Z", cancelsAtPeriodEnd: false, graceEndsAt: null },
  period: "2026-12",
  usage: { proposals: { used: 4, limit: 10, enforced: true }, aiCredits: { used: 450, limit: 500, enforced: true }, seats: { used: 2, limit: 5, enforced: true }, teams: { used: 0, limit: 2, enforced: true } },
  plans: [], canManage: false, billingAvailable: true, hasBillingAccount: true,
  ...overrides,
});

const setup = (options = {}) => {
  const calls = [];
  const fetch = createOrganizationBilling({
    customers: { async of(id) { calls.push(["customer", id]); return options.missing ? null : { customerId: options.noCustomer ? null : "cus_Abc123", planVersion: 2 }; } },
    summarize: async (id) => { calls.push(["summarize", id]); return summary(options.summary); },
    usage: async (staff, id, query) => {
      calls.push(["usage", id, query]);
      return {
        from: "2026-07-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z", organizationId: id,
        total: totals(700, 4_000_000),
        byMonth: [{ month: "2026-11", ...totals(250, 1_500_000) }, { month: "2026-12", ...totals(450, 2_500_000) }],
        byFeature: [{ feature: "extraction", ...totals(700, 4_000_000) }],
        byMember: [{ actorUserMongoId: "u1", name: "Dana Planner", email: "dana@example.com", ...totals(700, 4_000_000) }],
        balances: [], current: { reservedCredits: 0, activeSeats: 2 },
        unratedRuns: 0, unpricedModels: [], unsettledAttempts: 0,
      };
    },
    prices: { async pricedVersion(key, version) { calls.push(["price", key, version]); return { status: "published", currency: "USD", amounts: { month: 9900, year: 99_000 } }; } },
    gateway: () => options.noGateway ? null : {
      livemode: false,
      async listInvoices(customerId, limit) {
        calls.push(["invoices", customerId, limit]);
        if (options.stripeDown) throw new Error("stripe down");
        return [{ id: "in_123", number: "ABC-0001", status: "paid", totalCents: 99_000, amountPaidCents: 99_000, currency: "usd", created: 1_765_000_000 }];
      },
    },
    audit: { async append(event) { calls.push(["audit", event]); if (options.auditDown) throw new Error("audit down"); } },
    now: () => NOW,
    log: () => {},
  });
  return { fetch, calls };
};

test("recorded on the staff side first, then plan, billing, six months of usage, margin, Stripe link and invoices", async () => {
  const { fetch, calls } = setup();
  const detail = await fetch(STAFF, ORG);
  assert.deepEqual(calls.map(([name]) => name).slice(0, 2), ["customer", "audit"]);
  const audit = calls.find(([name]) => name === "audit")[1];
  assert.deepEqual([audit.organizationId, audit.actorUserId, audit.action, audit.targetId], [STAFF.organizationId, STAFF.adminId, ORGANIZATION_BILLING_AUDIT.read, ORG]);
  assert.deepEqual(calls.find(([name]) => name === "usage")[2], { from: "2026-07-01", to: "2026-12-14" });
  assert.deepEqual(detail.plan, { key: "pro", name: "Pro", version: 2, allowancePeriod: "monthly" });
  assert.deepEqual(detail.revenue, { monthlyCents: 8250, currency: "usd" }, "a yearly price counts as a twelfth");
  assert.deepEqual(detail.margin, { month: "2026-12", aiCostMicros: 2_500_000, credits: 450 });
  assert.equal(detail.billing.renewsAt, "2027-06-01T00:00:00.000Z");
  assert.equal(detail.stripe.dashboardUrl, "https://dashboard.stripe.com/test/customers/cus_Abc123");
  assert.deepEqual(detail.invoices.items[0], {
    id: "in_123", number: "ABC-0001", status: "paid", totalCents: 99_000, amountPaidCents: 99_000, currency: "usd",
    created: new Date(1_765_000_000 * 1000).toISOString(), dashboardUrl: "https://dashboard.stripe.com/test/invoices/in_123",
  });
  assert.deepEqual(calls.find(([name]) => name === "invoices"), ["invoices", "cus_Abc123", 12]);
  assert.equal("email" in detail.usage.byMember[0], false, "member names only");
  assert.doesNotMatch(JSON.stringify(detail), /@/);
});

test("refusals: not staff, a bad id and a missing organization read nothing and record nothing", async () => {
  for (const [staff, id, code] of [[{ ...STAFF, accountType: "planner" }, ORG, "FORBIDDEN"], [STAFF, "nope", "INVALID_ORGANIZATION_ID"]]) {
    const { fetch, calls } = setup();
    await assert.rejects(fetch(staff, id), { code });
    assert.equal(calls.length, 0);
  }
  const { fetch, calls } = setup({ missing: true });
  await assert.rejects(fetch(STAFF, ORG), { code: "ORGANIZATION_NOT_FOUND", status: 404 });
  assert.deepEqual(calls.map(([name]) => name), ["customer"]);
});

test("an audit failure fails the read before anything is read", async () => {
  const { fetch, calls } = setup({ auditDown: true });
  await assert.rejects(fetch(STAFF, ORG), /audit down/);
  assert.deepEqual(calls.map(([name]) => name), ["customer", "audit"]);
});

test("Stripe down: invoices unavailable, the rest stands; no Stripe or no customer: no link and no invoices", async () => {
  assert.deepEqual((await setup({ stripeDown: true }).fetch(STAFF, ORG)).invoices, { available: false });
  const offline = await setup({ noGateway: true }).fetch(STAFF, ORG);
  assert.deepEqual([offline.stripe, offline.invoices], [null, null]);
  const noCustomer = await setup({ noCustomer: true }).fetch(STAFF, ORG);
  assert.deepEqual([noCustomer.stripe, noCustomer.invoices], [null, null]);
});

test("no revenue on the free trial, without a subscription, or without a published price", async () => {
  assert.equal((await setup({ summary: { subscription: null } }).fetch(STAFF, ORG)).revenue, null);
  assert.equal((await setup({ summary: { plan: { key: "free_trial", name: "Free trial", allowancePeriod: "lifetime" } } }).fetch(STAFF, ORG)).revenue, null);
});

test("the route is a staff-only, rate-limited GET", () => {
  const route = fs.readFileSync(path.join(__dirname, "..", "routes/adminOrganizationBillingRoute.ts"), "utf8");
  assert.match(route, /router\.get\("\/admin\/organizations\/:organizationId\/billing", authenticate, staffOnly, organizationBillingReads, billingController\.organization\)/);
});
