require("ts-node/register/transpile-only");
// Subscriptions phase 5b: the staff organizations list with billing status, use against limits and
// filters (plan, billing, near or over a limit). In-memory ports.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOrganizationPlanManagement, usageBandOf } = require("../src/modules/entitlements/application/manageOrganizationPlans");
const { billingFilterOf } = require("../src/modules/entitlements/infrastructure/mongoOrganizationPlanDirectory");
const { staffBillingRow } = require("../src/modules/billing/application/billingSummary");

const hex = (n) => n.toString(16).padStart(24, "0");
const STAFF = { adminId: hex(900), organizationId: hex(901), role: "admin", accountType: "admin", correlationId: "c" };
const meter = (used, limit) => ({ used, limit });
const row = (proposals, credits = null, seats = meter(1, 5)) => ({
  status: "none", renewsAt: null, cancelsAtPeriodEnd: false, graceEndsAt: null, period: null,
  usage: { proposals, aiCredits: credits, seats },
});

const setup = ({ count = 3, rows = {}, failing = [] } = {}) => {
  const orgs = Array.from({ length: count }, (_, i) => ({
    id: hex(i + 1), name: `Org ${String(i + 1).padStart(4, "0")}`, slug: `org-${i + 1}`, status: "active", kind: "customer",
    plan: i % 2 ? null : "free_trial", proposalsCreated: 0, createdAt: null,
  }));
  const lists = [];
  const reads = [];
  const directory = {
    async list(input) {
      lists.push(input);
      return { organizations: orgs.slice(input.skip, input.skip + input.limit), total: orgs.length };
    },
  };
  const management = createOrganizationPlanManagement({
    directory, isValidId: () => true, env: {},
    billingRow: async (id) => {
      reads.push(id);
      if (failing.includes(id)) throw new Error("postgres down");
      return rows[id] ?? row(meter(0, 3));
    },
  });
  return { management, lists, reads, orgs };
};

test("usage band: over when any limit is reached, near from 80%, unlimited and zero limits ignored", () => {
  assert.equal(usageBandOf(row(meter(3, 3))), "over");
  assert.equal(usageBandOf(row(meter(1, 3), meter(400, 500))), "near");
  assert.equal(usageBandOf(row(meter(1, 3), meter(399, 500))), null);
  assert.equal(usageBandOf(row(meter(9, null), meter(5, 0), meter(1, null))), null);
  assert.equal(usageBandOf(row(meter(2, 3), meter(500, 500))), "over", "over wins over near");
});

test("billing filters map to the stored subscription", () => {
  assert.deepEqual(billingFilterOf("past_due"), { "subscription.status": { $in: ["past_due", "unpaid"] } });
  assert.deepEqual(billingFilterOf("canceling")["subscription.cancelAtPeriodEnd"], true);
  assert.deepEqual(billingFilterOf("active")["subscription.cancelAtPeriodEnd"], { $ne: true });
  assert.ok(billingFilterOf("none")["subscription.status"].$nin.includes("active"));
});

test("each row carries its billing; a row that can't be read is null, not a failed page", async () => {
  const { management, orgs } = setup({ failing: [hex(2)] });
  const page = await management.list(STAFF, {});
  assert.equal(page.organizations.length, 3);
  assert.deepEqual(page.organizations[0].billing.usage.proposals, { used: 0, limit: 3 });
  assert.equal(page.organizations[1].billing, null);
  assert.deepEqual(page.filters, { search: "", plan: null, billing: null, usage: null });
  assert.equal(page.scan, undefined);
  assert.equal(orgs.length, 3);
});

test("plan and billing filters go to the directory; the free trial also matches no plan; unknown values are ignored", async () => {
  const { management, lists } = setup();
  await management.list(STAFF, { plan: "free_trial", billing: "past_due" });
  assert.deepEqual([lists[0].plan, lists[0].billing], [{ key: "free_trial", orMissing: true }, "past_due"]);
  const page = await management.list(STAFF, { plan: "nope", billing: "$where", usage: "x" });
  assert.deepEqual([lists[1].plan, lists[1].billing], [null, null]);
  assert.deepEqual(page.filters, { search: "", plan: null, billing: null, usage: null });
});

test("near/over: reads each candidate up to the cap, pages the matches, says how many were checked", async () => {
  const rows = {};
  for (let i = 1; i <= 1001; i += 1) rows[hex(i)] = i % 10 === 0 ? row(meter(3, 3)) : row(meter(0, 3));
  const { management, lists, reads } = setup({ count: 1001, rows });
  const first = await management.list(STAFF, { usage: "over" });
  assert.deepEqual([lists[0].skip, lists[0].limit], [0, 1001]);
  assert.equal(reads.length, 1000, "the 1,001st is not read");
  assert.deepEqual(first.scan, { checked: 1000, truncated: true });
  assert.equal(first.pagination.total, 100);
  assert.equal(first.organizations.length, 20);
  assert.equal(first.organizations[0].id, hex(10));
  const sixth = await management.list(STAFF, { usage: "over", page: "5" });
  assert.equal(sixth.organizations.at(-1).id, hex(1000));
  assert.equal(sixth.pagination.hasNextPage, false);
});

test("the staff row is cut from the billing summary without plan offers or Stripe details", () => {
  const cut = staffBillingRow({
    plan: { key: "pro", name: "Pro", allowancePeriod: "monthly" }, exempt: false, status: "past_due",
    subscription: { status: "past_due", interval: "month", renewsAt: "2027-01-01T00:00:00.000Z", cancelsAtPeriodEnd: false, graceEndsAt: "2026-12-27T00:00:00.000Z" },
    period: "2026-12",
    usage: { proposals: { used: 4, limit: 10, enforced: true }, aiCredits: { used: 450, limit: 500, enforced: false }, seats: { used: 2, limit: 5, enforced: true }, teams: { used: 0, limit: 2, enforced: true } },
    plans: [{ key: "x" }], canManage: true, billingAvailable: true, hasBillingAccount: true,
  });
  assert.deepEqual(cut, {
    status: "past_due", renewsAt: "2027-01-01T00:00:00.000Z", cancelsAtPeriodEnd: false, graceEndsAt: "2026-12-27T00:00:00.000Z", period: "2026-12",
    usage: { proposals: { used: 4, limit: 10 }, aiCredits: { used: 450, limit: 500 }, seats: { used: 2, limit: 5 } },
  });
});

test("without a billing reader (tests, older wiring) the list answers as before", async () => {
  const management = createOrganizationPlanManagement({
    directory: { async list() { return { organizations: [{ id: hex(1), name: "A", slug: "a", status: "active", kind: "customer", plan: "free_trial", proposalsCreated: 0, createdAt: null }], total: 1 }; } },
    isValidId: () => true, env: {},
  });
  const page = await management.list(STAFF, { usage: "over" });
  assert.equal("billing" in page.organizations[0], false);
  assert.equal(page.filters.usage, null);
});
