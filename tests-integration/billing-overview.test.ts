// The admin billing overview's MongoDB source (subscriptions phase 5a) against the real database:
// organizations in id order with only their plan and subscription state, and the month's plan change
// records with their source, nothing else.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import Organization from "../modal/organizationModel";
import SecurityAuditEvent from "../modal/securityAuditEventModel";
import { PLAN_AUDIT } from "../src/modules/entitlements/application/manageOrganizationPlans";
import { mongoBillingOverview } from "../src/modules/billing/infrastructure/mongoBillingOverview";
import { connectMongo, disconnectMongo, ensureServices, randomMongoId } from "./setup";

const tag = randomMongoId().slice(0, 8);
const starter = `starter_${tag}`;
const pro = `pro_${tag}`;
const ids = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()].sort((x, y) => String(x).localeCompare(String(y)));
const since = new Date();

before(async () => {
  await ensureServices();
  await connectMongo();
  const pastDueSince = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  await Organization.create([
    {
      _id: ids[0], name: `Overview Paying ${tag}`, slug: `intov-${randomMongoId().slice(0, 12)}`, plan: "free_trial",
      stripeCustomerId: `cus_Ov${tag}`,
      subscription: { id: `sub_Ov${tag}`, status: "past_due", priceId: `price_Ov${tag}`, interval: "month", pastDueSince, lastEventId: `evt_Ov${tag}`, updatedAt: new Date() },
    },
    { _id: ids[1], name: `Overview Free ${tag}`, slug: `intov-${randomMongoId().slice(0, 12)}`, plan: "free_trial" },
    { _id: ids[2], name: `Overview Inactive ${tag}`, slug: `intov-${randomMongoId().slice(0, 12)}`, plan: "free_trial", status: "inactive" },
  ]);
  const record = (organizationId: mongoose.Types.ObjectId, metadata: Record<string, unknown>) => ({
    organizationId, action: PLAN_AUDIT.changed, targetType: "organization", targetId: String(organizationId),
    decision: "allowed" as const, reason: "integration", correlationId: `intov-${tag}`, metadata,
  });
  await SecurityAuditEvent.create([
    record(ids[0], { fromPlan: "free_trial", toPlan: starter, source: "stripe", subscriptionStatus: "active" }),
    record(ids[1], { fromPlan: "free_trial", toPlan: pro, note: "staff" }),
  ]);
});

// Audit events are append-only (the model refuses deletes): the two written here stay, tagged by
// their plan keys and correlation id, and match nothing else.
after(async () => {
  await Organization.deleteMany({ _id: { $in: ids } });
  await disconnectMongo();
});

test("organizations: active only, in id order, plan and subscription state without Stripe ids", async () => {
  const seen = [];
  let afterId: string | null = null;
  for (;;) {
    const page = await mongoBillingOverview.organizations(afterId, 2);
    if (page.length === 0) break;
    for (let i = 1; i < page.length; i += 1) assert.ok(page[i - 1].id < page[i].id, "id order");
    seen.push(...page);
    afterId = page[page.length - 1].id;
  }
  const mine = seen.filter((row) => ids.some((id) => String(id) === row.id));
  assert.deepEqual(mine.map((row) => row.id), [String(ids[0]), String(ids[1])], "the inactive organization is left out");
  assert.equal(mine[0].subscription?.status, "past_due");
  assert.equal(mine[0].subscription?.interval, "month");
  assert.ok(mine[0].subscription?.pastDueSince instanceof Date);
  assert.equal(mine[1].subscription, null);
  assert.doesNotMatch(JSON.stringify(mine), /cus_|sub_|price_|evt_/);
});

test("plan changes since a time: the source, a staff change by default", async () => {
  const { changes, truncated } = await mongoBillingOverview.planChanges(since, 10_000);
  assert.equal(truncated, false);
  const mine = changes.filter((change) => change.toPlan === starter || change.toPlan === pro);
  assert.deepEqual(mine.sort((x, y) => String(x.toPlan).localeCompare(String(y.toPlan))), [
    { fromPlan: "free_trial", toPlan: pro, source: "staff", subscriptionStatus: null },
    { fromPlan: "free_trial", toPlan: starter, source: "stripe", subscriptionStatus: "active" },
  ]);
  const capped = await mongoBillingOverview.planChanges(since, 1);
  assert.equal(capped.changes.length, 1);
  assert.equal(capped.truncated, true);
});
