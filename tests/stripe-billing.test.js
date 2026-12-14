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
    async retrieveSubscription(id) { calls.push(["retrieveSubscription", id]); return sub && sub.id === id ? sub : null; },
  };
  const billing = createBilling({
    gateway: () => (options.noGateway ? null : gateway),
    catalog: async () => catalog(),
    frontendUrl: "https://app.example.test/",
    log: () => undefined,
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
        organization.subscription = { id: update.subscription.id, status: update.subscription.status };
        return { fromPlan, toPlan: organization.plan };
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
  return { billing, calls, organization, events, setSubscription: (value) => { sub = value; } };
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
