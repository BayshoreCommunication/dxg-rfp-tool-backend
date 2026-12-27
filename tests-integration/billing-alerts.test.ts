// The staff billing alerts' reads (subscriptions phase 5e) against the real databases, under the
// API's own role: one organization's AI credits per UTC day and its unfinished Stripe webhooks, and
// nothing of another organization's; and the plan changes the nightly Stripe check made.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import { Pool } from "pg";
import { closePostgres } from "../config/postgres";
import SecurityAuditEvent from "../modal/securityAuditEventModel";
import { PLAN_AUDIT } from "../src/modules/entitlements/application/manageOrganizationPlans";
import { mongoReconciliationChanges } from "../src/modules/billing/infrastructure/mongoBillingOverview";
import { postgresAlertSignals } from "../src/modules/billing/infrastructure/postgresBillingAlerts";
import { TEST_APP_ROLE_URL, TEST_POSTGRES_URL } from "./env";
import { connectMongo, disconnectMongo, ensureAppRole, ensureMigrated, ensureServices, randomMongoId, seedTenant, type Tenant } from "./setup";

let admin: Pool;
let a: Tenant;
let b: Tenant;
const tag = randomMongoId().slice(0, 8);
const NOW = new Date();
const DAY = 86_400_000;
const today = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate()));
const dayKey = (date: Date) => date.toISOString().slice(0, 10);

const usage = (tenant: Tenant, credits: number, at: Date) =>
  admin.query(
    `INSERT INTO rfpilot.usage_events(id, organization_id, event_type, feature, quantity, credits, period_start, source_ref, occurred_at)
     VALUES ($1, $2, 'ai_run', 'proposal_draft', 1, $3, date_trunc('month', $4::timestamptz AT TIME ZONE 'UTC')::date, $5, $4)`,
    [crypto.randomUUID(), tenant.organizationId, credits, at, `alerts:${tag}:${crypto.randomUUID()}`],
  );
const webhook = (tenant: Tenant, receivedAt: Date, done: boolean) =>
  admin.query(
    `INSERT INTO rfpilot.billing_events(organization_id, stripe_event_id, event_type, livemode, outcome, applied_at, stripe_created_at, received_at)
     VALUES ($1, $2, 'invoice.payment_failed', false, $3, $4, $5, $5)`,
    [tenant.organizationId, `evt_${tag}${crypto.randomBytes(6).toString("hex")}`, done ? "applied" : "received", done ? receivedAt : null, receivedAt],
  );

before(async () => {
  await ensureServices();
  ensureMigrated();
  admin = new Pool({ connectionString: TEST_POSTGRES_URL, max: 2 });
  await ensureAppRole(admin);
  await closePostgres();
  process.env.POSTGRES_URL = TEST_POSTGRES_URL;
  a = await seedTenant("Alerts A");
  b = await seedTenant("Alerts B");
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  await connectMongo();
  await usage(a, 40, new Date(today.getTime() + 60_000));
  await usage(a, 60, new Date(today.getTime() + 120_000));
  await usage(a, 7, new Date(today.getTime() - 3 * DAY));
  await usage(a, 1000, new Date(today.getTime() - 60 * DAY)); // before the window
  await usage(b, 5000, new Date(today.getTime() + 60_000));
  await webhook(a, new Date(NOW.getTime() - 60 * 60_000), false);
  await webhook(a, new Date(NOW.getTime() - 30 * 60_000), false);
  await webhook(a, new Date(NOW.getTime() - 5 * 60_000), false); // too recent to call stuck
  await webhook(a, new Date(NOW.getTime() - 90 * 60_000), true);
  await webhook(b, new Date(NOW.getTime() - 60 * 60_000), false);
  for (const [organization, source, minutesAgo] of [[a, "reconciliation", 10], [b, "stripe_webhook", 20], [b, "reconciliation", 30]] as const) {
    await SecurityAuditEvent.collection.insertOne({
      organizationId: new mongoose.Types.ObjectId(organization.organizationMongoId), actorUserId: null, action: PLAN_AUDIT.changed,
      targetType: "organization", targetId: organization.organizationMongoId, decision: "allowed", reason: `stripe_${source}`,
      correlationId: `alerts-${tag}`, metadata: { fromPlan: "starter", toPlan: "free_trial", source: "stripe", billingSource: source },
      createdAt: new Date(NOW.getTime() - minutesAgo * 60_000),
    });
  }
});

after(async () => {
  // Audit events are append-only: the ones written here stay (they name random organizations).
  await disconnectMongo();
  await admin.end();
  await closePostgres();
});

test("one organization's credits per UTC day and its stuck webhooks, under its own tenant", async () => {
  const from = new Date(today.getTime() - 31 * DAY);
  const signals = await postgresAlertSignals.of(a.organizationMongoId, { from, now: new Date(NOW.getTime() + 5 * 60_000), stuckBefore: new Date(NOW.getTime() - 15 * 60_000) });
  assert.deepEqual(Object.fromEntries(signals.days.map((row) => [row.day, row.credits])), { [dayKey(today)]: 100, [dayKey(new Date(today.getTime() - 3 * DAY))]: 7 });
  assert.equal(signals.stuckWebhooks.count, 2);
  assert.equal(signals.stuckWebhooks.oldest?.getTime(), new Date(NOW.getTime() - 60 * 60_000).getTime());
  // An organization with no Postgres record yet has no signals.
  assert.deepEqual(await postgresAlertSignals.of(randomMongoId(), { from, now: NOW, stuckBefore: NOW }), { days: [], stuckWebhooks: { count: 0, oldest: null } });
});

test("lists the plan changes the nightly check made, and only those", async () => {
  const changes = (await mongoReconciliationChanges(new Date(NOW.getTime() - 60 * 60_000), 200)).changes
    .filter((change) => [a.organizationMongoId, b.organizationMongoId].includes(change.organizationId));
  assert.deepEqual(changes.map((change) => change.organizationId), [a.organizationMongoId, b.organizationMongoId]);
  assert.deepEqual([changes[0].fromPlan, changes[0].toPlan], ["starter", "free_trial"]);
  const one = await mongoReconciliationChanges(new Date(NOW.getTime() - 60 * 60_000), 1);
  assert.deepEqual([one.changes.length, one.truncated], [1, true]);
});
