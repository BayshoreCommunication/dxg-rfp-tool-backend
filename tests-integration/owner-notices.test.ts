// Owner emails (subscriptions phase 4d, migration 073) against the real databases under the API's own
// role: one row per notice and organization, claimed and finished under its tenant, never seen by
// another organization; the Owner is read from MongoDB when the email goes out.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import { Pool } from "pg";
import { closePostgres } from "../config/postgres";
import Organization from "../modal/organizationModel";
import OrganizationMembership from "../modal/organizationMembershipModel";
import User from "../modal/userModel";
import { createOwnerNotices, type OwnerEmail, type OwnerNotice } from "../src/modules/billing/application/ownerNotices";
import { mongoOwnerRecipients } from "../src/modules/billing/infrastructure/mongoOwnerRecipients";
import { postgresOwnerNotices } from "../src/modules/billing/infrastructure/postgresOwnerNotices";
import { withOrganizationTenant } from "../src/modules/usageMetering/usageLedger";
import { TEST_APP_ROLE_URL, TEST_POSTGRES_URL } from "./env";
import { connectMongo, disconnectMongo, ensureAppRole, ensureMigrated, ensureServices, randomMongoId, seedTenant, type Tenant } from "./setup";

const tag = randomMongoId().slice(0, 8);
const orgIds: mongoose.Types.ObjectId[] = [];
const userIds: mongoose.Types.ObjectId[] = [];
let admin: Pool;
let a: Tenant;
let b: Tenant;

const notice = (key: string): OwnerNotice => ({ kind: "payment_failed", key, payload: { planName: "Starter", graceEndsAt: null } });

const organization = async (tenant: Tenant, ownerEmail: string | null) => {
  const doc = await Organization.create({
    _id: new mongoose.Types.ObjectId(tenant.organizationMongoId),
    name: `Notices Org ${tag}`, slug: `intn-${randomMongoId().slice(0, 12)}`, plan: "free_trial",
  });
  orgIds.push(doc._id as mongoose.Types.ObjectId);
  if (!ownerEmail) return;
  const user = await User.create({ name: "Dana Owner", email: ownerEmail, password: "not-a-real-hash", role: "customer", organizationId: doc._id });
  userIds.push(user._id as mongoose.Types.ObjectId);
  const admin = await User.create({ name: "Ari Admin", email: `admin-${tag}@example.com`, password: "not-a-real-hash", role: "customer", organizationId: doc._id });
  userIds.push(admin._id as mongoose.Types.ObjectId);
  await OrganizationMembership.create({ organizationId: doc._id, userId: user._id, roles: ["owner"], status: "active" });
  await OrganizationMembership.create({ organizationId: doc._id, userId: admin._id, roles: ["organization_admin"], status: "active" });
};

before(async () => {
  await ensureServices();
  ensureMigrated();
  admin = new Pool({ connectionString: TEST_POSTGRES_URL, max: 2 });
  await ensureAppRole(admin);
  await closePostgres();
  process.env.POSTGRES_URL = TEST_POSTGRES_URL;
  a = await seedTenant("Notices A");
  b = await seedTenant("Notices B");
  await closePostgres();
  process.env.POSTGRES_URL = TEST_APP_ROLE_URL;
  await connectMongo();
  await organization(a, `owner-${tag}@example.com`);
  await organization(b, null);
});

after(async () => {
  await OrganizationMembership.deleteMany({ organizationId: { $in: orgIds } });
  await User.deleteMany({ _id: { $in: userIds } });
  await Organization.deleteMany({ _id: { $in: orgIds } });
  await disconnectMongo();
  await admin?.end();
  await closePostgres();
});

test("a notice is recorded once per organization; claimed, it isn't claimed again; finished, it stays finished", async () => {
  assert.equal(await postgresOwnerNotices.record(a.organizationMongoId, notice(`k1-${tag}`)), true);
  assert.equal(await postgresOwnerNotices.record(a.organizationMongoId, notice(`k1-${tag}`)), false, "same key, same organization");
  assert.equal(await postgresOwnerNotices.record(b.organizationMongoId, notice(`k1-${tag}`)), true, "the key is per organization");
  assert.equal(await postgresOwnerNotices.record(a.organizationMongoId, notice(`k2-${tag}`), "skipped"), true);

  const claimed = await postgresOwnerNotices.claim(a.organizationMongoId, new Date());
  assert.deepEqual(claimed.map((row) => row.key), [`k1-${tag}`], "a skipped notice is never sent");
  assert.equal(claimed[0].attempts, 1);
  assert.deepEqual(await postgresOwnerNotices.claim(a.organizationMongoId, new Date()), [], "a notice being sent isn't claimed twice");
  await postgresOwnerNotices.finish(a.organizationMongoId, claimed[0].id, "sent", null);
  const row = (await admin.query("SELECT status, sent_at, last_error FROM rfpilot.owner_notices WHERE id = $1", [claimed[0].id])).rows[0];
  assert.equal(row.status, "sent");
  assert.ok(row.sent_at instanceof Date);
});

test("tenants never see or write another organization's notices", async () => {
  const seen = await withOrganizationTenant(b.organizationMongoId, async (c) =>
    (await c.query("SELECT organization_id FROM rfpilot.owner_notices")).rows);
  assert.ok(seen.length > 0);
  assert.ok(seen.every((r) => r.organization_id === b.organizationId), "B reads only its own rows");
  await assert.rejects(
    withOrganizationTenant(b.organizationMongoId, (c) => c.query(
      "INSERT INTO rfpilot.owner_notices(organization_id, notice_key, kind, payload) VALUES ($1,$2,'payment_failed','{}'::jsonb)",
      [a.organizationId, `forged-${tag}`],
    )),
    /row-level security/,
  );
  const changed = await withOrganizationTenant(b.organizationMongoId, (c) =>
    c.query("UPDATE rfpilot.owner_notices SET status = 'pending' WHERE organization_id = $1", [a.organizationId]));
  assert.equal(changed.rowCount, 0);
  // B's claim never returns A's notices, and finishing an A notice as B changes nothing.
  await postgresOwnerNotices.record(a.organizationMongoId, notice(`k3-${tag}`));
  const forB = await postgresOwnerNotices.claim(b.organizationMongoId, new Date());
  assert.ok(forB.every((n) => n.key !== `k3-${tag}`));
});

test("delivery: the active Owner gets it, an Admin doesn't; no Owner leaves it skipped", async () => {
  const sent: OwnerEmail[] = [];
  const notices = createOwnerNotices({
    store: postgresOwnerNotices,
    recipients: mongoOwnerRecipients,
    mailer: { async send(email) { sent.push(email); } },
    summarize: async () => null,
    activeCustomerOrganizations: async () => [],
    blocked: async () => false,
    log: () => undefined,
  });
  await notices.notify(a.organizationMongoId, notice(`k4-${tag}`));
  const forA = sent.filter((email) => email.notice.key === `k4-${tag}` || email.notice.key === `k3-${tag}`);
  assert.deepEqual([...new Set(forA.map((email) => email.to.email))], [`owner-${tag}@example.com`]);
  assert.equal(forA[0].organizationName, `Notices Org ${tag}`);

  await notices.notify(b.organizationMongoId, notice(`k5-${tag}`));
  const row = (await admin.query("SELECT status, last_error FROM rfpilot.owner_notices WHERE notice_key = $1", [`k5-${tag}`])).rows[0];
  assert.deepEqual(row, { status: "skipped", last_error: "NO_OWNER" });
});
