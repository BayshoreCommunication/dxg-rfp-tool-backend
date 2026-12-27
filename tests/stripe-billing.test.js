"use strict";
// Subscriptions phase 3a: Stripe billing at unit level. Nothing here reaches Stripe: the gateway
// is a fake, and webhooks are signed locally with Stripe's own test helper and checked by the real
// signature code. The database side is in tests-integration/stripe-billing.test.ts.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Stripe = require("stripe");
const domain = require("../src/modules/billing/domain/billing");
const { createBilling, subscriptionIdOf } = require("../src/modules/billing/application/billing");
const { createStripeGateway, stripeConfigFrom } = require("../src/modules/billing/infrastructure/stripeGateway");
const { builtInCatalog } = require("../src/modules/entitlements/domain/planCatalog");

const root = path.join(__dirname, "..");
const ORG = "64b7f0c2a1b2c3d4e5f60718";
const OTHER = "64b7f0c2a1b2c3d4e5f60719";
const WEBHOOK_SECRET = "whsec_unit_test_secret";
const OWNER = { organizationId: ORG, userId: "64b7f0c2a1b2c3d4e5f60701", roles: ["owner"] };
const STAFF = { adminId: "64b7f0c2a1b2c3d4e5f60702", organizationId: OTHER, role: "admin", accountType: "admin", correlationId: "c" };

const catalog = () => {
  const base = builtInCatalog({});
  const starter = {
    key: "starter", name: "Starter", version: 2, visibility: "public", sortOrder: 1, retired: false, allowancePeriod: "monthly",
    limits: { proposals: 10, aiCredits: 100, seats: 3, teams: 1 }, features: base.plans.get("free_trial").features,
  };
  const hidden = { ...starter, key: "secret", visibility: "hidden" };
  return { ...base, plans: new Map([...base.plans, ["starter", starter], ["secret", hidden]]) };
};

const subscription = (overrides = {}) => ({
  id: "sub_A1", customer: "cus_A1", status: "active", metadata: { organizationId: ORG },
  priceId: "price_starter2m", interval: "month", currentPeriodEnd: 1_800_000_000, cancelAtPeriodEnd: false, livemode: false,
  ...overrides,
});

const setup = (options = {}) => {
  const calls = [];
  const organization = {
    id: ORG, name: "Acme", kind: "customer", plan: "free_trial", stripeCustomerId: "cus_A1", subscription: null,
    ...(options.organization ?? {}),
  };
  const recordedPrices = new Map(Object.entries(options.recordedPrices ?? { "starter:2:month:false": "price_starter2m" }));
  const events = new Map();
  const real = createStripeGateway({ secretKey: "sk_test_unit", webhookSecret: WEBHOOK_SECRET, livemode: false }, new Stripe("sk_test_unit"));
  let sub = options.subscription === undefined ? subscription() : options.subscription;
  const clock = { now: options.now ?? new Date("2026-12-14T12:00:00Z") };
  let graceDays = options.graceDays ?? 7;
  const gateway = {
    livemode: false,
    verifyEvent: real.verifyEvent,
    async findPrice(key) { calls.push(["findPrice", key]); return options.stripePrices?.[key] ?? null; },
    async createProduct(input, key) { calls.push(["createProduct", input, key]); return "prod_new1"; },
    async createPrice(input, key) { calls.push(["createPrice", input, key]); return `price_new${input.interval}`; },
    async createCustomer(input, key) { calls.push(["createCustomer", input, key]); return "cus_New1"; },
    async createCheckout(input) { calls.push(["createCheckout", input]); return { url: "https://checkout.stripe.test/s" }; },
    async createPortal(input) { calls.push(["createPortal", input]); return { url: "https://billing.stripe.test/p" }; },
    async hasLiveSubscription(customerId) { calls.push(["hasLiveSubscription", customerId]); return options.stripeHasLive === true; },
    async retrieveSubscription(id) {
      calls.push(["retrieveSubscription", id]);
        return sub && sub.id === id ? sub : null;
    },
    async oldestOpenInvoice(id) { calls.push(["oldestOpenInvoice", id]); return options.openInvoiceSince ?? null; },
  };
  const billing = createBilling({
    gateway: () => (options.noGateway ? null : gateway),
    catalog: async () => catalog(),
    frontendUrl: "https://app.example.test/",
    log: () => undefined,
    ...(options.notify ? { notify: options.notify } : {}),
    now: () => clock.now,
    settings: {
      async graceDays() { return graceDays; },
      async setGraceDays(days, actor, reason) { calls.push(["setGraceDays", days, actor, reason]); graceDays = days; },
    },
    organizations: {
      async find(id) { return id === ORG ? { ...organization } : null; },
      async setCustomer(id, customerId) {
        calls.push(["setCustomer", id, customerId]);
        organization.stripeCustomerId ??= customerId;
        return organization.stripeCustomerId;
      },
      async applySubscription(id, customerId, update) {
        calls.push(["apply", id, customerId, update]);
        if (id !== ORG || organization.stripeCustomerId !== customerId) return null;
        const fromPlan = organization.plan;
        if (update.plan) organization.plan = update.plan.key;
        organization.subscription = { id: update.subscription.id, status: update.subscription.status, pastDueSince: update.subscription.pastDueSince };
        organization.billingStatus = update.billingStatus;
        return { fromPlan, toPlan: organization.plan };
      },
      async withSubscription(query) {
        calls.push(["withSubscription", query]);
        if (query.afterId || !organization.subscription) return [];
        return [{ id: ORG, subscriptionId: organization.subscription.id }];
      },
    },
    prices: {
      async priceFor(key, version, interval, livemode) { return recordedPrices.get(`${key}:${version}:${interval}:${livemode}`) ?? null; },
      async versionOfPrice(priceId) {
        for (const [k, v] of recordedPrices) if (v === priceId) { const [planKey, version] = k.split(":"); return { planKey, version: Number(version) }; }
        return null;
      },
      async pricedVersion(key, version) {
        return options.versions?.[`${key}:${version}`] ?? null;
      },
      async record(input) {
        calls.push(["record", input]);
        recordedPrices.set(`${input.planKey}:${input.version}:${input.interval}:${input.livemode}`, input.priceId);
      },
    },
    events: {
      async receive(orgId, event) {
        const existing = events.get(event.id);
        if (existing && existing !== "received") return "done";
        events.set(event.id, "received");
        return "new";
      },
      async finish(orgId, eventId, outcome, detail) { events.set(eventId, `${outcome}${detail ? `:${detail}` : ""}`); },
      async serialize(orgId, subscriptionId, work) {
        calls.push(["serialize", orgId, subscriptionId]);
        if (options.notReady) { const { BillingError } = domain; throw new BillingError("ORGANIZATION_NOT_READY", "x", 409); }
        return work();
      },
    },
  });
  return { billing, calls, organization, events, clock, setSubscription: (value) => { sub = value; } };
};

let eventSerial = 0;
const signed = (type, object, overrides = {}) => {
  eventSerial += 1;
  const payload = JSON.stringify({
    id: `evt_unit${eventSerial}`, object: "event", type, created: 1_765_700_000, livemode: false,
    data: { object }, api_version: "2026-11-18.endive", ...overrides,
  });
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { body: Buffer.from(payload), header, id: `evt_unit${eventSerial}` };
};

test("Stripe settings: none means not set up; only a test key without live mode; a webhook secret is required", () => {
  assert.equal(stripeConfigFrom({}), null);
  assert.deepEqual(stripeConfigFrom({ STRIPE_SECRET_KEY: "sk_test_abc", STRIPE_WEBHOOK_SECRET: "whsec_x" }), { secretKey: "sk_test_abc", webhookSecret: "whsec_x", livemode: false });
  assert.throws(() => stripeConfigFrom({ STRIPE_SECRET_KEY: "sk_live_abc", STRIPE_WEBHOOK_SECRET: "whsec_x" }), /must be a test key/);
  assert.throws(() => stripeConfigFrom({ STRIPE_SECRET_KEY: "sk_test_abc", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_LIVE_MODE: "true" }), /not a live key/);
  assert.throws(() => stripeConfigFrom({ STRIPE_SECRET_KEY: "sk_test_abc" }), /STRIPE_WEBHOOK_SECRET/);
  assert.equal(stripeConfigFrom({ STRIPE_SECRET_KEY: "sk_live_abc", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_LIVE_MODE: "true" }).livemode, true);
});

test("statuses: what each does to the plan and the billing status", () => {
  assert.deepEqual(["active", "trialing", "past_due", "unpaid"].map(domain.effectOf), ["subscribed", "subscribed", "subscribed", "subscribed"]);
  assert.deepEqual(["canceled", "incomplete_expired"].map(domain.effectOf), ["ended", "ended"]);
  assert.deepEqual(["incomplete", "paused", "something_new"].map(domain.effectOf), ["pending", "pending", "pending"]);
  assert.deepEqual(["active", "past_due", "canceled", "incomplete"].map(domain.billingStatusOf), ["active", "past_due", "canceled", "none"]);
  assert.equal(domain.priceLookupKey("starter", 2, "year", false), "rfpilot_starter_v2_year_test");
  assert.equal(domain.priceLookupKey("starter", 2, "year", true), "rfpilot_starter_v2_year");
});

test("checkout: Owner only, a public priced plan, one Stripe customer per organization", async () => {
  const { billing, calls, organization } = setup({ organization: { stripeCustomerId: null } });
  await assert.rejects(billing.checkout({ ...OWNER, roles: ["organization_admin"] }, { planKey: "starter", interval: "month" }), { code: "OWNER_ONLY", status: 403 });
  await assert.rejects(billing.checkout(OWNER, { planKey: "starter", interval: "week" }), { code: "INVALID_BILLING_INTERVAL" });
  await assert.rejects(billing.checkout(OWNER, { planKey: "secret", interval: "month" }), { code: "PLAN_NOT_AVAILABLE" });
  await assert.rejects(billing.checkout(OWNER, { planKey: "free_trial", interval: "month" }), { code: "PLAN_NOT_AVAILABLE" });
  await assert.rejects(billing.checkout(OWNER, { planKey: "starter", interval: "year" }), { code: "PRICE_NOT_AVAILABLE", status: 409 });
  assert.equal(calls.length, 0, "nothing reaches Stripe before every check passes");

  const result = await billing.checkout(OWNER, { planKey: "starter", interval: "month" });
  assert.deepEqual(result, { url: "https://checkout.stripe.test/s" });
  assert.deepEqual(calls[0], ["createCustomer", { organizationId: ORG, name: "Acme" }, `rfpilot-customer-${ORG}-test`]);
  assert.equal(organization.stripeCustomerId, "cus_New1");
  const { idempotencyKey, ...checkout } = calls.find(([name]) => name === "createCheckout")[1];
  assert.match(idempotencyKey, new RegExp(`^rfpilot-checkout-${ORG}-starter-v2-month-\\d+$`), "a double click gets the same page");
  assert.deepEqual(checkout, {
    customerId: "cus_New1", priceId: "price_starter2m", organizationId: ORG, planKey: "starter", version: 2,
    successUrl: "https://app.example.test/settings/billing?checkout=success",
    cancelUrl: "https://app.example.test/settings/billing?checkout=canceled",
  });
  await billing.checkout(OWNER, { planKey: "starter", interval: "month" });
  assert.equal(calls.filter(([name]) => name === "createCustomer").length, 1, "the stored customer is reused");
});

test("checkout and portal: a live subscription goes to the portal; holding tenants and unset billing are refused", async () => {
  const live = setup({ organization: { subscription: { id: "sub_A1", status: "past_due" } } });
  await assert.rejects(live.billing.checkout(OWNER, { planKey: "starter", interval: "month" }), { code: "ALREADY_SUBSCRIBED", status: 409 });
  assert.deepEqual(await live.billing.portal(OWNER), { url: "https://billing.stripe.test/p" });
  assert.deepEqual(live.calls.at(-1), ["createPortal", { customerId: "cus_A1", returnUrl: "https://app.example.test/settings/billing" }]);
  const ended = setup({ organization: { subscription: { id: "sub_A1", status: "canceled" } } });
  await ended.billing.checkout(OWNER, { planKey: "starter", interval: "month" });

  const fresh = setup({ organization: { stripeCustomerId: null } });
  await assert.rejects(fresh.billing.portal(OWNER), { code: "NO_BILLING_ACCOUNT" });
  await assert.rejects(setup({ organization: { kind: "legacy_holding" } }).billing.checkout(OWNER, { planKey: "starter", interval: "month" }), { code: "BILLING_NOT_AVAILABLE" });
  await assert.rejects(setup({ noGateway: true }).billing.checkout(OWNER, { planKey: "starter", interval: "month" }), { code: "BILLING_NOT_CONFIGURED", status: 503 });
});

test("staff create a version's Stripe prices once: found by lookup key, recorded, and never duplicated", async () => {
  const versions = { "starter:3:": null, "starter:3": { name: "Starter", status: "published", currency: "usd", amounts: { month: 4900, year: 49000 } } };
  const { billing, calls } = setup({ versions, recordedPrices: {} });
  await assert.rejects(billing.createStripePrices({ ...STAFF, accountType: "customer" }, "starter", "3", { reason: "go live" }), { code: "FORBIDDEN" });
  await assert.rejects(billing.createStripePrices(STAFF, "starter", "3", { reason: "x" }), { code: "INVALID_CATALOG_EDIT" });
  await assert.rejects(billing.createStripePrices(STAFF, "starter", "9", { reason: "go live" }), { code: "PLAN_NOT_FOUND" });

  const result = await billing.createStripePrices(STAFF, "starter", "3", { reason: "go live" });
  assert.deepEqual(result.prices, [{ interval: "month", priceId: "price_newmonth" }, { interval: "year", priceId: "price_newyear" }]);
  assert.equal(calls.filter(([name]) => name === "createProduct").length, 1, "one product per version");
  assert.deepEqual(calls.filter(([name]) => name === "createPrice").map(([, input, key]) => [input.amount, input.lookupKey, key]), [
    [4900, "rfpilot_starter_v3_month_test", "rfpilot-price-rfpilot_starter_v3_month_test"],
    [49000, "rfpilot_starter_v3_year_test", "rfpilot-price-rfpilot_starter_v3_year_test"],
  ]);
  assert.equal(calls.filter(([name]) => name === "record").length, 2);

  const before = calls.length;
  await billing.createStripePrices(STAFF, "starter", "3", { reason: "again" });
  assert.equal(calls.length, before, "a recorded price isn't looked up or made again");
});

test("staff prices: a price Stripe already has is recorded, not made again; a different one is refused", async () => {
  const versions = { "starter:3": { name: "Starter", status: "published", currency: "usd", amounts: { month: 4900 } } };
  const found = setup({ versions, recordedPrices: {}, stripePrices: { rfpilot_starter_v3_month_test: { priceId: "price_old", productId: "prod_old", amount: 4900, currency: "usd", active: true } } });
  const result = await found.billing.createStripePrices(STAFF, "starter", "3", { reason: "retry" });
  assert.deepEqual(result.prices, [{ interval: "month", priceId: "price_old" }]);
  assert.ok(!found.calls.some(([name]) => name === "createPrice" || name === "createProduct"));

  const mismatch = setup({ versions, recordedPrices: {}, stripePrices: { rfpilot_starter_v3_month_test: { priceId: "price_old", productId: "prod_old", amount: 100, currency: "usd", active: true } } });
  await assert.rejects(mismatch.billing.createStripePrices(STAFF, "starter", "3", { reason: "retry" }), { code: "STRIPE_PRICE_MISMATCH" });
  const draft = setup({ versions: { "starter:3": { ...versions["starter:3"], status: "draft" } } });
  await assert.rejects(draft.billing.createStripePrices(STAFF, "starter", "3", { reason: "early" }), { code: "VERSION_NOT_PUBLISHED" });
});

test("webhook: the signature is checked over the exact bytes", async () => {
  const { billing, calls } = setup();
  const event = signed("customer.subscription.updated", { id: "sub_A1", object: "subscription" });
  await assert.rejects(billing.webhook(event.body, undefined), { code: "WEBHOOK_SIGNATURE_INVALID" });
  await assert.rejects(billing.webhook(Buffer.from(event.body.toString().replace("sub_A1", "sub_B1")), event.header), { code: "WEBHOOK_SIGNATURE_INVALID" });
  const forged = Stripe.webhooks.generateTestHeaderString({ payload: event.body.toString(), secret: "whsec_someone_else" });
  await assert.rejects(billing.webhook(event.body, forged), { code: "WEBHOOK_SIGNATURE_INVALID" });
  assert.equal(calls.length, 0);
});

test("webhook: the current subscription sets the plan, once per event", async () => {
  const { billing, calls, organization, events } = setup();
  const event = signed("customer.subscription.updated", { id: "sub_A1", object: "subscription", status: "canceled" });
  assert.deepEqual(await billing.webhook(event.body, event.header), { outcome: "applied" });
  // The event body said canceled; Stripe says active now. What Stripe says now wins.
  const update = calls.find(([name]) => name === "apply")[3];
  assert.deepEqual(update.plan, { key: "starter", version: 2 });
  assert.equal(update.billingStatus, "active");
  assert.deepEqual(update.subscription.currentPeriodEnd, new Date(1_800_000_000 * 1000));
  assert.equal(organization.plan, "starter");
  assert.equal(events.get(event.id), "applied");
  assert.deepEqual(await billing.webhook(event.body, event.header), { outcome: "duplicate" });
  assert.equal(calls.filter(([name]) => name === "apply").length, 1);
});

test("webhook: checkout and invoice events find their subscription; other events are ignored", async () => {
  assert.equal(subscriptionIdOf({ type: "checkout.session.completed", object: { mode: "subscription", subscription: "sub_A1" } }), "sub_A1");
  assert.equal(subscriptionIdOf({ type: "checkout.session.completed", object: { mode: "payment", subscription: "sub_A1" } }), null);
  assert.equal(subscriptionIdOf({ type: "invoice.paid", object: { parent: { subscription_details: { subscription: "sub_A1" } } } }), "sub_A1");
  assert.equal(subscriptionIdOf({ type: "invoice.payment_failed", object: { subscription: { id: "sub_A1" } } }), "sub_A1");
  assert.equal(subscriptionIdOf({ type: "customer.subscription.deleted", object: { id: "not-a-sub" } }), null);

  const { billing } = setup();
  const invoice = signed("invoice.paid", { id: "in_1", object: "invoice", parent: { subscription_details: { subscription: "sub_A1" } } });
  assert.deepEqual(await billing.webhook(invoice.body, invoice.header), { outcome: "applied" });
  const other = signed("customer.created", { id: "cus_A1", object: "customer" });
  assert.deepEqual(await billing.webhook(other.body, other.header), { outcome: "ignored", detail: "not_handled" });
  const live = signed("customer.subscription.updated", { id: "sub_A1" }, { livemode: true });
  assert.deepEqual(await billing.webhook(live.body, live.header), { outcome: "ignored", detail: "other_mode" });
});

test("webhook: an event never touches an organization whose stored customer isn't the subscription's", async () => {
  for (const [label, options] of [
    ["another customer", { subscription: subscription({ customer: "cus_Evil" }) }],
    ["metadata naming another organization", { subscription: subscription({ metadata: { organizationId: OTHER } }) }],
    ["no metadata", { subscription: subscription({ metadata: {} }) }],
    ["no stored customer", { organization: { stripeCustomerId: null } }],
  ]) {
    const { billing, calls } = setup(options);
    const event = signed("customer.subscription.updated", { id: "sub_A1" });
    assert.deepEqual(await billing.webhook(event.body, event.header), { outcome: "ignored", detail: "organization_not_matched" }, label);
    assert.ok(!calls.some(([name]) => name === "apply"), label);
  }
});

test("webhook: ended, pending, unknown price, and an earlier subscription", async () => {
  const ended = setup({ subscription: subscription({ status: "canceled" }), organization: { plan: "starter", subscription: { id: "sub_A1", status: "active" } } });
  let event = signed("customer.subscription.deleted", { id: "sub_A1" });
  assert.deepEqual(await ended.billing.webhook(event.body, event.header), { outcome: "applied" });
  assert.equal(ended.organization.plan, "free_trial");
  assert.equal(ended.calls.find(([name]) => name === "apply")[3].billingStatus, "canceled");

  const pending = setup({ subscription: subscription({ status: "incomplete" }) });
  event = signed("customer.subscription.created", { id: "sub_A1" });
  await pending.billing.webhook(event.body, event.header);
  assert.equal(pending.calls.find(([name]) => name === "apply")[3].plan, null, "an unpaid first invoice changes no plan");

  const unknown = setup({ subscription: subscription({ priceId: "price_madeinstripe" }) });
  event = signed("customer.subscription.updated", { id: "sub_A1" });
  assert.deepEqual(await unknown.billing.webhook(event.body, event.header), { outcome: "ignored", detail: "unknown_price" });
  assert.equal(unknown.events.get(event.id), "ignored:unknown_price");

  const earlier = setup({ subscription: subscription({ id: "sub_Old", status: "canceled" }), organization: { plan: "starter", subscription: { id: "sub_New", status: "active" } } });
  event = signed("customer.subscription.deleted", { id: "sub_Old" });
  assert.deepEqual(await earlier.billing.webhook(event.body, event.header), { outcome: "ignored", detail: "other_subscription" });
  assert.equal(earlier.organization.plan, "starter", "an old subscription ending doesn't end the current one");
});

test("staff plan changes are refused while Stripe owns the plan", async () => {
  const { createOrganizationPlanManagement } = require("../src/modules/entitlements/application/manageOrganizationPlans");
  const organization = { id: ORG, name: "Acme", slug: "acme", status: "active", kind: "customer", plan: "starter", proposalsCreated: 0, createdAt: null, billedByStripe: true };
  const management = createOrganizationPlanManagement({
    directory: {
      async find() { return organization; },
      async changePlan() { throw new Error("must not be called"); },
      async history() { return []; },
      async staffNames() { return new Map(); },
      async list() { return { organizations: [], total: 0 }; },
    },
    isValidId: () => true,
    catalog: async () => catalog(),
  });
  await assert.rejects(management.change(STAFF, ORG, { plan: "free_trial" }), { code: "PLAN_MANAGED_BY_BILLING", status: 409 });
  const directory = fs.readFileSync(path.join(root, "src/modules/entitlements/infrastructure/mongoOrganizationPlanDirectory.ts"), "utf8");
  assert.match(directory, /"subscription\.status": \{ \$nin: \[\.\.\.LIVE_SUBSCRIPTION_STATUSES\] \}/, "the write itself refuses too");
});

test("the webhook reads the raw body before express.json, and migration 071 keeps tenants apart", () => {
  const server = fs.readFileSync(path.join(root, "server.ts"), "utf8");
  const mount = 'app.use("/api/v1/billing", stripeWebhookRoutes);';
  assert.ok(server.indexOf(mount) > 0);
  assert.ok(server.indexOf(mount) < server.indexOf("app.use(express.json());"));
  const migration = fs.readFileSync(path.join(root, "migrations/postgres/071_stripe_billing.up.sql"), "utf8");
  for (const table of ["plan_version_prices", "billing_events"]) {
    assert.match(migration, new RegExp(`ALTER TABLE rfpilot\\.${table} FORCE ROW LEVEL SECURITY`));
  }
  assert.match(migration, /CREATE POLICY tenant_billing_events ON rfpilot\.billing_events\s+USING \(organization_id = rfpilot\.current_organization_id\(\)\)/);
  assert.match(migration, /REVOKE EXECUTE ON FUNCTION rfpilot\.catalog_record_stripe_price\(.*\) FROM PUBLIC/);
  assert.doesNotMatch(migration, /\bcard_|billing_address|customer_email/, "no payment or contact details are stored");
});

test("over HTTP: the mounted webhook checks the signature on the raw bytes, before express.json", async () => {
  const express = require("express");
  const saved = { key: process.env.STRIPE_SECRET_KEY, secret: process.env.STRIPE_WEBHOOK_SECRET };
  process.env.STRIPE_SECRET_KEY = "sk_test_unit_http";
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  const stripeWebhookRoutes = require("../routes/stripeWebhookRoute").default;
  const app = express();
  app.use("/api/v1/billing", stripeWebhookRoutes);
  app.use(express.json());
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/v1/billing/stripe/webhook`;
  try {
    // A type the webhook ignores, so nothing is looked up in Stripe.
    const event = signed("customer.created", { id: "cus_A1", object: "customer" });
    const post = (body, signature) => fetch(url, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": signature }, body });
    let res = await post(event.body, event.header);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true, outcome: "ignored" });
    // The same JSON with different spacing is different bytes: the signature no longer matches.
    res = await post(JSON.stringify(JSON.parse(event.body.toString()), null, 2), event.header);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { received: false, code: "WEBHOOK_SIGNATURE_INVALID" });
  } finally {
    server.close();
    process.env.STRIPE_SECRET_KEY = saved.key ?? "";
    process.env.STRIPE_WEBHOOK_SECRET = saved.secret ?? "";
  }
});

test("review fixes: Stripe's own live subscription blocks a second checkout; billing is the Owner's, not staff's", async () => {
  const { billing, calls } = setup({ stripeHasLive: true });
  await assert.rejects(billing.checkout(OWNER, { planKey: "starter", interval: "month" }), { code: "ALREADY_SUBSCRIBED" });
  assert.ok(!calls.some(([name]) => name === "createCheckout"));
  const { hasOrganizationAction } = require("../src/modules/identity/domain/authorizationPolicy");
  assert.deepEqual(["owner", "organization_admin", "team_manager", "planner", "viewer", "dxg_admin", "super_admin"].map((role) => hasOrganizationAction([role], "billing:manage")),
    [true, false, false, false, false, false, false]);
  await assert.rejects(billing.checkout({ ...OWNER, roles: ["dxg_admin"] }, { planKey: "starter", interval: "month" }), { code: "OWNER_ONLY" });
  const route = fs.readFileSync(path.join(root, "routes/billingRoute.ts"), "utf8");
  assert.equal((route.match(/authorizeAction\("billing:manage"\)/g) ?? []).length, 2);
});

test("review fixes: archived Stripe price; webhooks run under the subscription lock and re-read Stripe; unprojected organizations don't make Stripe retry", async () => {
  const versions = { "starter:3": { name: "Starter", status: "published", currency: "usd", amounts: { month: 4900 } } };
  const archived = setup({ versions, recordedPrices: {}, stripePrices: { rfpilot_starter_v3_month_test: { priceId: "price_old", productId: "prod_old", amount: 4900, currency: "usd", active: false } } });
  await assert.rejects(archived.billing.createStripePrices(STAFF, "starter", "3", { reason: "retry" }), { code: "STRIPE_PRICE_INACTIVE" });

  const locked = setup();
  const event = signed("invoice.paid", { id: "in_2", parent: { subscription_details: { subscription: "sub_A1" } } });
  await locked.billing.webhook(event.body, event.header);
  const names = locked.calls.map(([name]) => name);
  assert.deepEqual(names, ["retrieveSubscription", "serialize", "retrieveSubscription", "apply"], "the state written is read again inside the lock");

  const stale = setup({ organization: { subscription: { id: "sub_A1", status: "canceled" } } });
  const late = signed("invoice.paid", { id: "in_3", parent: { subscription_details: { subscription: "sub_A1" } } });
  assert.deepEqual(await stale.billing.webhook(late.body, late.header), { outcome: "ignored", detail: "subscription_ended" });

  const notReady = setup({ notReady: true });
  const queued = signed("customer.subscription.updated", { id: "sub_A1" });
  assert.deepEqual(await notReady.billing.webhook(queued.body, queued.header), { outcome: "ignored", detail: "organization_not_ready" });
});

// ---- Phase 3b: failed payments (D7) ----
const DAY = 24 * 60 * 60 * 1000;

test("grace: a failed payment keeps the plan for the grace period, counted from the first one seen; then the free trial; paying restores the plan", async () => {
  const t = setup({ organization: { plan: "starter", subscription: { id: "sub_A1", status: "active", pastDueSince: null } } });
  const start = t.clock.now;
  t.setSubscription(subscription({ status: "past_due" }));
  const failed = signed("invoice.payment_failed", { id: "in_f1", parent: { subscription_details: { subscription: "sub_A1" } } });
  assert.equal((await t.billing.webhook(failed.body, failed.header)).outcome, "applied");
  assert.equal(t.organization.plan, "starter", "the plan stays during the grace period");
  assert.equal(t.organization.billingStatus, "past_due");
  assert.equal(t.organization.subscription.pastDueSince.getTime(), start.getTime());

  t.clock.now = new Date(start.getTime() + 6 * DAY);
  const retry = signed("invoice.payment_failed", { id: "in_f2", parent: { subscription_details: { subscription: "sub_A1" } } });
  await t.billing.webhook(retry.body, retry.header);
  assert.equal(t.organization.plan, "starter");
  assert.equal(t.organization.subscription.pastDueSince.getTime(), start.getTime(), "a later failure doesn't restart the grace period");

  t.clock.now = new Date(start.getTime() + 7 * DAY);
  const sweep = await t.billing.sweepGrace();
  assert.deepEqual(sweep, { checked: 1, applied: 1, unchanged: 0, failed: 0, stopped: false });
  const query = t.calls.find(([name]) => name === "withSubscription")[1];
  assert.equal(query.pastDueBefore.getTime(), start.getTime(), "the sweep asks for organizations past due since before now minus 7 days");
  assert.equal(t.organization.plan, "free_trial", "the grace period is over: free trial, no data removed");
  assert.equal(t.organization.billingStatus, "past_due");

  t.setSubscription(subscription({ status: "active" }));
  const paid = signed("invoice.paid", { id: "in_p1", parent: { subscription_details: { subscription: "sub_A1" } } });
  await t.billing.webhook(paid.body, paid.header);
  assert.equal(t.organization.plan, "starter", "paying again restores the plan");
  assert.equal(t.organization.subscription.pastDueSince, null);
  const last = t.calls.filter(([name]) => name === "apply").at(-1)[3];
  assert.equal(last.source, "stripe_webhook");
});

test("grace: zero days ends the plan at the first failed payment; the sweep re-reads Stripe and a payment made meanwhile wins", async () => {
  const zero = setup({ graceDays: 0, organization: { plan: "starter" } });
  zero.setSubscription(subscription({ status: "unpaid" }));
  const failed = signed("customer.subscription.updated", { id: "sub_A1" });
  await zero.billing.webhook(failed.body, failed.header);
  assert.equal(zero.organization.plan, "free_trial");

  const since = new Date("2026-12-01T00:00:00Z");
  const paidMeanwhile = setup({ organization: { plan: "starter", subscription: { id: "sub_A1", status: "past_due", pastDueSince: since } } });
  paidMeanwhile.setSubscription(subscription({ status: "active" }));
  const result = await paidMeanwhile.billing.sweepGrace();
  assert.equal(result.applied, 1);
  assert.equal(paidMeanwhile.organization.plan, "starter", "Stripe says paid: the plan stays");
  const update = paidMeanwhile.calls.find(([name]) => name === "apply")[3];
  assert.equal(update.source, "grace_sweep");
  assert.equal(update.eventId, null);
  assert.deepEqual(paidMeanwhile.calls.filter(([name]) => name !== "withSubscription").map(([name]) => name).slice(0, 3), ["serialize", "retrieveSubscription", "apply"], "under the subscription lock");
});

test("reconciliation: every stored subscription is re-read; a missed cancellation is caught; one failure doesn't stop the run; no Stripe means nothing runs", async () => {
  const missed = setup({ organization: { plan: "starter", subscription: { id: "sub_A1", status: "active", pastDueSince: null } } });
  missed.setSubscription(subscription({ status: "canceled" }));
  assert.deepEqual(await missed.billing.reconcile(), { checked: 1, applied: 1, unchanged: 0, failed: 0, stopped: false });
  assert.equal(missed.organization.plan, "free_trial");
  assert.equal(missed.calls.find(([name]) => name === "withSubscription")[1].pastDueBefore, undefined);

  const broken = setup({ notReady: true, organization: { subscription: { id: "sub_A1", status: "active", pastDueSince: null } } });
  assert.deepEqual(await broken.billing.reconcile(), { checked: 1, applied: 0, unchanged: 0, failed: 1, stopped: false });

  const foreign = setup({ organization: { subscription: { id: "sub_A1", status: "active", pastDueSince: null } } });
  foreign.setSubscription(subscription({ metadata: { organizationId: OTHER } }));
  assert.deepEqual(await foreign.billing.reconcile(), { checked: 1, applied: 0, unchanged: 1, failed: 0, stopped: false }, "a subscription naming another organization changes nothing");

  await assert.rejects(setup({ noGateway: true }).billing.reconcile(), { code: "BILLING_NOT_CONFIGURED" });
});

test("grace setting: staff only, a reason, 0 to 60 whole days; routes and cron jobs are wired", async () => {
  const t = setup();
  await assert.rejects(t.billing.graceDays({ ...STAFF, accountType: "user" }), { code: "FORBIDDEN" });
  assert.deepEqual(await t.billing.graceDays(STAFF), { graceDays: 7 });
  await assert.rejects(t.billing.setGraceDays(STAFF, { graceDays: 10 }), { code: "INVALID_CATALOG_EDIT" });
  for (const bad of [-1, 61, 2.5, "10", null]) {
    await assert.rejects(t.billing.setGraceDays(STAFF, { graceDays: bad, reason: "policy change" }), { code: "INVALID_GRACE_DAYS" });
  }
  assert.deepEqual(await t.billing.setGraceDays(STAFF, { graceDays: 14, reason: "policy change" }), { graceDays: 14 });
  assert.deepEqual(t.calls.find(([name]) => name === "setGraceDays"), ["setGraceDays", 14, STAFF.adminId, "policy change"]);

  const route = fs.readFileSync(path.join(root, "routes/adminPlanCatalogRoute.ts"), "utf8");
  assert.match(route, /router\.get\("\/admin\/plan-catalog\/billing\/grace-days", authenticate, staffOnly,/);
  assert.match(route, /router\.put\("\/admin\/plan-catalog\/billing\/grace-days", authenticate, staffOnly, catalogWrites,/);
  const cron = fs.readFileSync(path.join(root, "utils/cronJobs.ts"), "utf8");
  assert.match(cron, /runBillingChecks\(\);\s*\}, 60 \* 60 \* 1000\)/, "hourly");
  assert.match(cron, /runBillingChecks\(\);\s*\}, 5 \* 60 \* 1000\)/, "and soon after the worker starts");
  assert.match(cron, /if \(billingRunning\) return;/, "never two runs at once");
  assert.match(cron, /Date\.now\(\) - lastReconciledAt <= 23 \* 60 \* 60 \* 1000\) continue;/, "the full check runs once more than 23 hours have passed");
  const migration = fs.readFileSync(path.join(root, "migrations/postgres/072_billing_grace.up.sql"), "utf8");
  assert.match(migration, /value integer NOT NULL CHECK \(value BETWEEN 0 AND 60\)/);
  assert.match(migration, /INSERT INTO rfpilot\.billing_settings\(key, value\) VALUES \('grace_days', 7\)/);
});

test("review fixes (3b): a plan staff give a former subscriber stays; the grace period counts from Stripe's oldest unpaid invoice; a run stops when Stripe is down", async () => {
  // Stored canceled, Stripe canceled: nothing to do, whatever plan staff set since.
  const former = setup({ organization: { plan: "enterprise", subscription: { id: "sub_A1", status: "canceled", pastDueSince: null } } });
  former.setSubscription(subscription({ status: "canceled" }));
  assert.equal((await former.billing.reconcile()).unchanged, 1);
  const late = signed("customer.subscription.deleted", { id: "sub_A1" });
  assert.deepEqual(await former.billing.webhook(late.body, late.header), { outcome: "ignored", detail: "already_ended" });
  assert.equal(former.organization.plan, "enterprise");
  assert.ok(!former.calls.some(([name]) => name === "apply"));

  // First seen today, but Stripe's invoice has been unpaid for 10 days: the grace period is over.
  const now = new Date("2026-12-14T12:00:00Z");
  const backlog = setup({ now, openInvoiceSince: Math.floor(now.getTime() / 1000) - 10 * 86400, organization: { plan: "starter" } });
  backlog.setSubscription(subscription({ status: "past_due" }));
  const seen = signed("customer.subscription.updated", { id: "sub_A1" });
  await backlog.billing.webhook(seen.body, seen.header);
  assert.equal(backlog.organization.plan, "free_trial");
  assert.equal(backlog.organization.subscription.pastDueSince.getTime(), now.getTime() - 10 * 86400_000);

  // An earlier start we already hold is never moved later by Stripe's list.
  const held = new Date("2026-12-01T00:00:00Z");
  const keep = setup({ graceDays: 30, openInvoiceSince: Math.floor(now.getTime() / 1000) - 86400, organization: { plan: "starter", subscription: { id: "sub_A1", status: "past_due", pastDueSince: held } } });
  keep.setSubscription(subscription({ status: "past_due" }));
  await keep.billing.reconcile();
  assert.equal(keep.organization.subscription.pastDueSince.getTime(), held.getTime());

  // Five failures in a row stop the run (ten organizations, Stripe unreachable).
  let served = 0;
  const failing = createBilling({
    gateway: () => ({ livemode: false, async retrieveSubscription() { served += 1; throw Object.assign(new Error("down"), { type: "StripeConnectionError" }); } }),
    organizations: { async withSubscription({ afterId }) { return afterId ? [] : Array.from({ length: 10 }, (_, i) => ({ id: ORG.slice(0, 22) + String(10 + i), subscriptionId: `sub_X${i}` })); } },
    prices: {}, events: { async serialize(org, sub, work) { return work(); } },
    settings: { async graceDays() { return 7; } },
    catalog: async () => catalog(), frontendUrl: "https://app.example.test", log: () => undefined,
  });
  const result = await failing.reconcile();
  assert.equal(served, 5);
  assert.deepEqual(result, { checked: 5, applied: 0, unchanged: 0, failed: 5, stopped: true });
});

test("Owner emails (4d): a failed payment once, with its grace date; each plan change with why", async () => {
  const told = [];
  const t = setup({
    organization: { plan: "starter", subscription: { id: "sub_A1", status: "active", pastDueSince: null } },
    notify: async (organizationId, notice) => { told.push({ organizationId, notice }); },
  });
  const start = t.clock.now;
  t.setSubscription(subscription({ status: "past_due" }));
  for (const id of ["in_f1", "in_f2"]) {
    const failed = signed("invoice.payment_failed", { id, parent: { subscription_details: { subscription: "sub_A1" } } });
    await t.billing.webhook(failed.body, failed.header);
  }
  assert.deepEqual(told.map(({ notice }) => notice.kind), ["payment_failed"], "a second failure in the same grace period tells nothing new");
  assert.deepEqual(told[0].notice.payload, { planName: "Starter", graceEndsAt: new Date(start.getTime() + 7 * DAY).toISOString() });
  assert.match(told[0].notice.key, new RegExp(`^payment_failed:[0-9a-f]{20}:${start.toISOString()}$`));
  assert.equal(told[0].organizationId, ORG);

  t.clock.now = new Date(start.getTime() + 7 * DAY);
  await t.billing.sweepGrace();
  assert.deepEqual(told.at(-1).notice.payload, { fromPlanName: "Starter", toPlanName: "Free trial", reason: "payment_failed" });

  t.setSubscription(subscription({ status: "active" }));
  const paid = signed("invoice.paid", { id: "in_p1", parent: { subscription_details: { subscription: "sub_A1" } } });
  await t.billing.webhook(paid.body, paid.header);
  assert.deepEqual(told.at(-1).notice.payload, { fromPlanName: "Free trial", toPlanName: "Starter", reason: "subscribed" });
  assert.match(told.at(-1).notice.key, /^plan:[0-9a-f]{20}:starter:2:[0-9a-f]{20}$/);
  const count = told.length;
  await t.billing.reconcile();
  assert.equal(told.length, count, "a check that changes nothing tells nothing");

  t.setSubscription(subscription({ status: "canceled" }));
  const ended = signed("customer.subscription.deleted", { id: "sub_A1" });
  await t.billing.webhook(ended.body, ended.header);
  assert.equal(told.at(-1).notice.payload.reason, "canceled");
  assert.doesNotMatch(JSON.stringify(told), /cus_|sub_|evt_|in_|@/, "no Stripe ids or contact details in a notice");
});
