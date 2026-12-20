// The staff Usage and billing tab's MongoDB lookup (subscriptions phase 5c) against the real
// database: the stored Stripe customer and plan version of one active customer organization, and
// nothing for a missing, inactive or legacy holding organization, or a malformed customer id.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import Organization from "../modal/organizationModel";
import { mongoBillingCustomers } from "../src/modules/billing/infrastructure/mongoBillingCustomers";
import { connectMongo, disconnectMongo, ensureServices, randomMongoId } from "./setup";

const tag = randomMongoId().slice(0, 8);
const [paying, free, inactive, odd] = [0, 1, 2, 3].map(() => new mongoose.Types.ObjectId());
const slug = () => `intob-${randomMongoId().slice(0, 12)}`;

before(async () => {
  await ensureServices();
  await connectMongo();
  await Organization.create([
    { _id: paying, name: `Billing Paying ${tag}`, slug: slug(), plan: "free_trial", planVersion: 3, stripeCustomerId: `cus_Ob${tag}` },
    { _id: free, name: `Billing Free ${tag}`, slug: slug(), plan: "free_trial" },
    { _id: inactive, name: `Billing Inactive ${tag}`, slug: slug(), plan: "free_trial", status: "inactive", stripeCustomerId: `cus_Oi${tag}` },
  ]);
  // The model refuses a malformed customer id; written straight to the collection, as older data could be.
  await Organization.collection.insertOne({ _id: odd, name: `Billing Odd ${tag}`, slug: slug(), kind: "customer", status: "active", plan: "free_trial", stripeCustomerId: "not a customer id" });
});

after(async () => {
  await Organization.deleteMany({ _id: { $in: [paying, free, inactive, odd] } });
  await disconnectMongo();
});

test("one active organization's stored customer and plan version, and nothing else", async () => {
  assert.deepEqual(await mongoBillingCustomers.of(String(paying)), { customerId: `cus_Ob${tag}`, planVersion: 3 });
  assert.deepEqual(await mongoBillingCustomers.of(String(free)), { customerId: null, planVersion: null });
  assert.deepEqual(await mongoBillingCustomers.of(String(odd)), { customerId: null, planVersion: null }, "a malformed customer id is never sent to Stripe");
  assert.equal(await mongoBillingCustomers.of(String(inactive)), null);
  assert.equal(await mongoBillingCustomers.of(String(new mongoose.Types.ObjectId())), null);
  assert.equal(await mongoBillingCustomers.of("nope"), null);
});
