// The staff member usage page's proposal count (subscriptions phase 5d) against the real database:
// one member's proposals in one organization, per UTC month in the window, and nothing else.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import Proposal from "../modal/proposalsModel";
import { mongoMemberProposals } from "../src/modules/staffAccess/infrastructure/mongoMemberProposals";
import { connectMongo, disconnectMongo, ensureServices } from "./setup";

const organization = new mongoose.Types.ObjectId();
const other = new mongoose.Types.ObjectId();
const member = new mongoose.Types.ObjectId();
const colleague = new mongoose.Types.ObjectId();
const ids: mongoose.Types.ObjectId[] = [];

const at = (iso: string) => new Date(iso);
before(async () => {
  await ensureServices();
  await connectMongo();
  const rows = [
    { organizationId: organization, userId: member, createdAt: at("2026-03-10T00:00:00Z") },
    { organizationId: organization, userId: member, createdAt: at("2026-03-31T23:59:59Z") },
    { organizationId: organization, userId: member, createdAt: at("2026-04-01T00:00:00Z") },
    { organizationId: organization, userId: member, createdAt: at("2025-12-31T23:59:59Z") }, // before the window
    { organizationId: organization, userId: colleague, createdAt: at("2026-03-10T00:00:00Z") },
    { organizationId: other, userId: member, createdAt: at("2026-03-10T00:00:00Z") },
  ];
  for (const row of rows) {
    const _id = new mongoose.Types.ObjectId();
    ids.push(_id);
    // Written straight to the collection so createdAt is the one given.
    await Proposal.collection.insertOne({ _id, ...row, updatedAt: row.createdAt, event: { eventName: "Member usage" } });
  }
});

after(async () => {
  await Proposal.deleteMany({ _id: { $in: ids } });
  await disconnectMongo();
});

test("counts one member's proposals in one organization, per UTC month in the window", async () => {
  const counts = await mongoMemberProposals.createdByMonth(String(organization), String(member), at("2026-01-01T00:00:00Z"), at("2027-01-01T00:00:00Z"));
  assert.deepEqual(Object.fromEntries(counts), { "2026-03": 2, "2026-04": 1 });
  assert.equal((await mongoMemberProposals.createdByMonth("nope", String(member), at("2026-01-01T00:00:00Z"), at("2027-01-01T00:00:00Z"))).size, 0);
});
