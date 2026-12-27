// Stripe billing (subscriptions phases 3a and 3b, migrations 071 and 072) against the real databases under the API's
// own role. Stripe itself is a fake: no network call is made. Webhooks are signed locally and
// checked by Stripe's own signature code. Uses its own plan key, retired afterwards.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import { Pool } from "pg";
import Stripe from "stripe";
import { closePostgres, postgresPool } from "../config/postgres";
import Organization from "../modal/organizationModel";
import SecurityAuditEvent from "../modal/securityAuditEventModel";
import { createBilling } from "../src/modules/billing/application/billing";
import { createBillingSummary } from "../src/modules/billing/application/billingSummary";
import { billingAccounts } from "../src/modules/billing/infrastructure/billingAccounts";
import { mongoBillingOrganizations } from "../src/modules/billing/infrastructure/mongoBillingOrganizations";
import { postgresBillingEvents, postgresBillingPrices, postgresBillingSettings } from "../src/modules/billing/infrastructure/postgresBilling";
import { createStripeGateway, type BillingGateway, type GatewaySubscription } from "../src/modules/billing/infrastructure/stripeGateway";
import { organizationPlanManagement } from "../src/modules/entitlements/composition";
import { FEATURE_KEYS, type FeatureKey } from "../src/modules/entitlements/domain/planCatalog";
import { planCatalog, refreshPlanCatalog, resetPlanCatalogForTests } from "../src/modules/entitlements/infrastructure/postgresPlanCatalog";
import { postgresPlanCatalogStore } from "../src/modules/entitlements/infrastructure/postgresPlanCatalogStore";
import { withOrganizationTenant } from "../src/modules/usageMetering/usageLedger";
import { TEST_APP_ROLE_URL, TEST_POSTGRES_URL } from "./env";
import { connectMongo, disconnectMongo, ensureAppRole, ensureMigrated, ensureServices, randomMongoId, seedTenant, type Tenant } from "./setup";

const ACTOR = { actor: randomMongoId(), reason: "integration test" };
const STAFF = { adminId: ACTOR.actor, organizationId: randomMongoId(), role: "admin", accountType: "admin", correlationId: "c" };
const KEY = `intb_${randomMongoId().slice(0, 10)}`;
const SECRET = "whsec_integration_secret";
const tag = randomMongoId().slice(0, 8);
const features = Object.fromEntries(FEATURE_KEYS.map((key) => [key, true])) as Record<FeatureKey, boolean>;
const orgIds: mongoose.Types.ObjectId[] = [];
let admin: Pool;
let a: Tenant;
let b: Tenant;
let current: GatewaySubscription | null = null;
let clock = new Date();
const created: string[] = [];

const signer = createStripeGateway({ secretKey: "sk_test_integration", webhookSecret: SECRET, livemode: false }, new Stripe("sk_test_integration"));
const gateway: BillingGateway = {
  livemode: false,
  verifyEvent: signer.verifyEvent,
  async findPrice() { return null; },
  async createProduct() { created.push("product"); return `prod_${tag}`; },
  async createPrice(input) { created.push(`price:${input.interval}`); return `price_${tag}${input.interval}`; },
  async createCustomer() { return `cus_${tag}new`; },
  async createCheckout() { return { url: "https://checkout.stripe.test/s" }; },
  async createPortal() { return { url: "https://billing.stripe.test/p" }; },
  async hasLiveSubscription() { return false; },
  async retrieveSubscription(id) { return current && current.id === id ? current : null; },
  async oldestOpenInvoice() { return null; },
  async listInvoices() { return []; },
};
const billing = createBilling({
  gateway: () => gateway,
  organizations: mongoBillingOrganizations,
  prices: postgresBillingPrices,
  events: postgresBillingEvents,
  settings: postgresBillingSettings,
  catalog: () => planCatalog(),
  frontendUrl: "https://app.example.test",
  log: () => undefined,
  now: () => clock,
});

let serial = 0;
const signed = (type: string, object: Record<string, unknown>) => {
  serial += 1;
  const id = `evt_${tag}${serial}`;
  const payload = JSON.stringify({ id, object: "event", type, created: Math.floor(Date.now() / 1000), livemode: false, data: { object } });
  return { id, body: Buffer.from(payload), header: Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET }) };
};

const organization = async (tenant: Tenant, customer: string) => {
  const doc = await Organization.create({
    _id: new mongoose.Types.ObjectId(tenant.organizationMongoId),
    name: `Billing Org ${tag}`, slug: `intb-${randomMongoId().slice(0, 12)}`, plan: "free_trial", stripeCustomerId: customer,
  });
  orgIds.push(doc._id as mongoose.Types.ObjectId);
};

before(async () => {
  await ensureServices();
  ensureMigrated();
  admin = new Pool({ connectionString: TEST_POSTGRES_URL, max: 2 });
  await ensureAppRole(admin);
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  await connectMongo();
  await postgresPlanCatalogStore.createPlan({ key: KEY, name: "Billing", visibility: "public", sortOrder: 98, ...ACTOR });
  await postgresPlanCatalogStore.saveDraft(KEY, {
    allowancePeriod: "monthly", limits: { proposals: 5, aiCredits: 50, seats: 3, teams: 1 }, features,
    priceMonthlyCents: 4900, priceYearlyCents: null, currency: "usd", note: null, ...ACTOR,
  });
  await postgresPlanCatalogStore.publish(KEY, 1, "at_renewal", 0, ACTOR);
  resetPlanCatalogForTests();
  await refreshPlanCatalog();
  process.env.POSTGRES_URL = TEST_POSTGRES_URL;
  await closePostgres();
  a = await seedTenant("Billing A");
  b = await seedTenant("Billing B");
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  await organization(a, `cus_${tag}a`);
  await organization(b, `cus_${tag}b`);
});

after(async () => {
  await postgresPlanCatalogStore.updatePlan(KEY, { name: "Billing", visibility: "hidden", sortOrder: 98, retired: true, ...ACTOR }).catch(() => undefined);
  await Organization.deleteMany({ _id: { $in: orgIds } });
  await disconnectMongo();
  await admin?.end();
  await closePostgres();
});

test("staff record a version's Stripe price once; tenants read it and can't write it", async () => {
  await assert.rejects(billing.createStripePrices(STAFF, KEY, 1, { reason: "x" }), { code: "INVALID_CATALOG_EDIT" });
  const result = await billing.createStripePrices(STAFF, KEY, 1, { reason: "Create test prices" });
  assert.deepEqual(result.prices, [{ interval: "month", priceId: `price_${tag}month` }]);
  assert.deepEqual(created, ["product", "price:month"], "a version with no yearly price gets no yearly Stripe price");
  await billing.createStripePrices(STAFF, KEY, 1, { reason: "Create test prices again" });
  assert.equal(created.length, 2, "a recorded price is never made twice");

  assert.equal(await postgresBillingPrices.priceFor(KEY, 1, "month", false), `price_${tag}month`);
  assert.equal(await postgresBillingPrices.priceFor(KEY, 1, "month", true), null, "a test price is never a live one");
  assert.deepEqual(await postgresBillingPrices.versionOfPrice(`price_${tag}month`, false), { planKey: KEY, version: 1 });
  const changes = (await admin.query("SELECT action, detail FROM rfpilot.catalog_changes WHERE plan_key = $1 AND action = 'stripe_price_recorded'", [KEY])).rows;
  assert.equal(changes.length, 1);

  // A price that doesn't match the version is refused by the database itself.
  await assert.rejects(postgresPool().query(
    "SELECT rfpilot.catalog_record_stripe_price($1,1,'year','prod_x','price_wrong',100,'usd',false,$2,'wrong')", [KEY, ACTOR.actor],
  ), /does not match/);
  // The API's role writes no price row and changes none.
  await assert.rejects(postgresPool().query(
    `INSERT INTO rfpilot.plan_version_prices(plan_version_id, billing_interval, stripe_product_id, stripe_price_id, unit_amount_cents, currency, livemode)
     SELECT plan_version_id, 'year', 'prod_x', 'price_forged', 1, 'usd', false FROM rfpilot.plan_version_prices LIMIT 1`,
  ), /permission denied|row-level security/);
  const changed = await postgresPool().query("UPDATE rfpilot.plan_version_prices SET unit_amount_cents = 1").catch((error: Error) => error);
  assert.ok(changed instanceof Error ? /permission denied|row-level security|never changes/.test(changed.message) : changed.rowCount === 0);
});

test("a signed webhook moves the organization onto its Stripe plan once, and the event stays with it", async () => {
  current = {
    id: `sub_${tag}a`, customer: `cus_${tag}a`, status: "active", metadata: { organizationId: a.organizationMongoId },
    priceId: `price_${tag}month`, interval: "month", currentPeriodEnd: Math.floor(Date.now() / 1000) + 30 * 86400, cancelAtPeriodEnd: false, livemode: false,
  };
  const event = signed("checkout.session.completed", { id: `cs_${tag}`, object: "checkout.session", mode: "subscription", subscription: current.id });
  assert.deepEqual(await billing.webhook(event.body, event.header), { outcome: "applied" });
  assert.deepEqual(await billing.webhook(event.body, event.header), { outcome: "duplicate" });

  const org = await Organization.findById(a.organizationMongoId).lean();
  assert.equal(org?.plan, KEY);
  assert.equal(org?.planVersion, 1);
  assert.equal(org?.billingStatus, "active");
  assert.equal(org?.subscription?.id, current.id);
  assert.equal(org?.subscription?.lastEventId, event.id);
  const audits = await SecurityAuditEvent.find({ organizationId: a.organizationMongoId, reason: "stripe_subscription" }).lean();
  assert.equal(audits.length, 1, "the plan change is in the organization's plan history, once");
  assert.equal((audits[0].metadata as Record<string, unknown>).toPlan, KEY);

  const own = await withOrganizationTenant(a.organizationMongoId, (c) => c.query("SELECT stripe_event_id, outcome, event_type FROM rfpilot.billing_events"));
  assert.deepEqual(own.rows, [{ stripe_event_id: event.id, outcome: "applied", event_type: "checkout.session.completed" }]);
  const other = await withOrganizationTenant(b.organizationMongoId, (c) => c.query("SELECT count(*)::int AS n FROM rfpilot.billing_events"));
  assert.equal(other.rows[0].n, 0, "another organization sees none of it");

  // Recorded events are marked done once and never changed or removed.
  await assert.rejects(withOrganizationTenant(a.organizationMongoId, (c) =>
    c.query("UPDATE rfpilot.billing_events SET event_type = 'invoice.paid' WHERE stripe_event_id = $1", [event.id])), /only marked done/);
  await assert.rejects(withOrganizationTenant(a.organizationMongoId, (c) =>
    c.query("DELETE FROM rfpilot.billing_events WHERE stripe_event_id = $1", [event.id])), /never removed/);
});

test("staff can't change a Stripe-billed organization's plan; a canceled subscription falls back to the free trial", async () => {
  await assert.rejects(organizationPlanManagement.change(STAFF, a.organizationMongoId, { plan: "free_trial" }), { code: "PLAN_MANAGED_BY_BILLING" });
  current = { ...current!, status: "canceled" };
  const event = signed("customer.subscription.deleted", { id: current.id, object: "subscription" });
  assert.deepEqual(await billing.webhook(event.body, event.header), { outcome: "applied" });
  const org = await Organization.findById(a.organizationMongoId).lean();
  assert.equal(org?.plan, "free_trial");
  assert.equal(org?.billingStatus, "canceled");
  // With the subscription ended, staff manage the plan again.
  const changed = await organizationPlanManagement.change(STAFF, a.organizationMongoId, { plan: "free_trial" });
  assert.equal(changed.changed, false);
});

test("an event naming another organization's customer changes nothing anywhere", async () => {
  current = {
    id: `sub_${tag}x`, customer: `cus_${tag}a`, status: "active", metadata: { organizationId: b.organizationMongoId },
    priceId: `price_${tag}month`, interval: "month", currentPeriodEnd: null, cancelAtPeriodEnd: false, livemode: false,
  };
  const event = signed("customer.subscription.created", { id: current.id, object: "subscription" });
  assert.deepEqual(await billing.webhook(event.body, event.header), { outcome: "ignored", detail: "organization_not_matched" });
  assert.equal((await Organization.findById(b.organizationMongoId).lean())?.plan, "free_trial");
  const recorded = await admin.query("SELECT count(*)::int AS n FROM rfpilot.billing_events WHERE stripe_event_id = $1", [event.id]);
  assert.equal(recorded.rows[0].n, 0, "an unmatched event isn't stored under any organization");
});

test("phase 3b: a failed payment keeps the plan for the grace period set in the catalog, then the hourly check ends it", async () => {
  const graceBefore = await postgresBillingSettings.graceDays();
  try {
    // The API's role changes the setting only through the catalog writer's function, with a reason.
    const direct = await postgresPool().query("UPDATE rfpilot.billing_settings SET value = 1").catch((error: Error) => error);
    assert.ok(direct instanceof Error ? /permission denied|row-level security/.test(direct.message) : direct.rowCount === 0, "a direct write changes nothing");
    assert.equal(await postgresBillingSettings.graceDays(), graceBefore);
    await assert.rejects(postgresBillingSettings.setGraceDays(61, ACTOR.actor, "too long"), { code: "INVALID_GRACE_DAYS" });
    await postgresBillingSettings.setGraceDays(3, ACTOR.actor, `integration grace ${tag}`);
    assert.equal(await postgresBillingSettings.graceDays(), 3);
    const change = await admin.query("SELECT detail FROM rfpilot.catalog_changes WHERE action = 'billing_setting_changed' AND reason = $1", [`integration grace ${tag}`]);
    assert.deepEqual(change.rows.map((row) => row.detail.to), [3]);

    await Organization.updateOne({ _id: b.organizationMongoId }, { $set: { stripeCustomerId: `cus_${tag}b` } });
    current = {
      id: `sub_${tag}b`, customer: `cus_${tag}b`, status: "active", metadata: { organizationId: b.organizationMongoId },
      priceId: `price_${tag}month`, interval: "month", currentPeriodEnd: null, cancelAtPeriodEnd: false, livemode: false,
    };
    const start = new Date();
    clock = start;
    const subscribed = signed("customer.subscription.created", { id: current.id, object: "subscription" });
    assert.equal((await billing.webhook(subscribed.body, subscribed.header)).outcome, "applied");
    current = { ...current, status: "past_due" };
    const failed = signed("invoice.payment_failed", { id: `in_${tag}`, parent: { subscription_details: { subscription: current.id } } });
    assert.equal((await billing.webhook(failed.body, failed.header)).outcome, "applied");
    let org = await Organization.findById(b.organizationMongoId).lean();
    assert.equal(org?.plan, KEY, "the plan stays during the grace period");
    assert.equal(org?.billingStatus, "past_due");
    assert.equal(org?.subscription?.pastDueSince?.getTime(), start.getTime());

    clock = new Date(start.getTime() + 2 * 86400_000);
    await billing.sweepGrace();
    assert.equal((await Organization.findById(b.organizationMongoId).lean())?.plan, KEY, "two days in: still within three");

    clock = new Date(start.getTime() + 3 * 86400_000);
    await billing.sweepGrace();
    org = await Organization.findById(b.organizationMongoId).lean();
    assert.equal(org?.plan, "free_trial", "past the grace period: free trial");
    assert.equal(org?.subscription?.lastEventId, failed.id, "the hourly check keeps the last Stripe event it had");
    const audit = await SecurityAuditEvent.findOne({ organizationId: b.organizationMongoId, reason: "stripe_grace_sweep" }).lean();
    assert.equal((audit?.metadata as Record<string, unknown>)?.toPlan, "free_trial", "the fallback is in the plan history");

    // The nightly check finds the payment Stripe took and restores the plan.
    current = { ...current, status: "active" };
    await billing.reconcile();
    org = await Organization.findById(b.organizationMongoId).lean();
    assert.equal(org?.plan, KEY);
    assert.equal(org?.subscription?.pastDueSince, null);
  } finally {
    clock = new Date();
    await postgresBillingSettings.setGraceDays(graceBefore, ACTOR.actor, "integration grace restored");
  }
});

test("phase 4a: the Plan & billing summary reads the organization's own plan, credits and prices, and nothing of another's", async () => {
  const summarize = createBillingSummary({
    accounts: billingAccounts, prices: postgresBillingPrices, settings: postgresBillingSettings,
    catalog: () => planCatalog(), gateway: () => gateway,
  });
  const own = await summarize({ organizationId: b.organizationMongoId, roles: ["owner"] });
  assert.equal(own.plan.key, KEY, "organization B is on the Stripe plan after the 3b test");
  assert.equal(own.usage.aiCredits?.limit, 50);
  assert.equal(own.usage.aiCredits?.used, 0);
  assert.equal(own.hasBillingAccount, true);
  assert.equal(own.canManage, true);
  const offered = own.plans.find((plan) => plan.key === KEY);
  assert.deepEqual(offered?.prices, { month: { amountCents: 4900, currency: "usd", buyable: true } });
  assert.equal(offered?.current, true);
  assert.doesNotMatch(JSON.stringify(own), /cus_|sub_|price_/);
  const viewer = await summarize({ organizationId: a.organizationMongoId, roles: ["viewer"] });
  assert.equal(viewer.canManage, false);
  assert.equal(viewer.plan.key, "free_trial", "A's own plan, not B's");
});
