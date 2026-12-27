"use strict";
// Subscriptions phase 4b (D4): the organization's usage page (GET /api/organization/usage).
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const { hasOrganizationAction } = require("../src/modules/identity/domain/authorizationPolicy");
const { createOrganizationUsageReport, usageMonths } = require("../src/modules/usageMetering/organizationUsageReport");
const { createOrganizationUsageRouter } = require("../routes/organizationUsageRoute");

const ORG = "64b7f0c2a1b2c3d4e5f60718";
const ANA = "aaaaaaaaaaaaaaaaaaaaaaa1";
const BEN = "aaaaaaaaaaaaaaaaaaaaaaa2";
const LEFT = "aaaaaaaaaaaaaaaaaaaaaaa3";
const STRANGER = "aaaaaaaaaaaaaaaaaaaaaaa9";
const STAFF = "bbbbbbbbbbbbbbbbbbbbbbb1";
const NOW = new Date("2026-12-14T12:00:00Z");

const ROWS = [
  { month: "2026-11", memberUserMongoId: ANA, eventType: "ai_run", feature: "conversation_chat", events: 4, credits: 40 },
  { month: "2026-12", memberUserMongoId: ANA, eventType: "ai_run", feature: "proposal_draft", events: 2, credits: 25 },
  { month: "2026-12", memberUserMongoId: ANA, eventType: "proposal_created", feature: null, events: 3, credits: 0 },
  { month: "2026-12", memberUserMongoId: LEFT, eventType: "ai_run", feature: "conversation_chat", events: 1, credits: 10 },
  { month: "2026-12", memberUserMongoId: STRANGER, eventType: "ai_run", feature: "platform_assistant", events: 1, credits: 5 },
  { month: "2026-12", memberUserMongoId: null, eventType: "proposal_created", feature: null, events: 1, credits: 0 },
  { month: "2026-12", memberUserMongoId: STAFF, eventType: "staff_adjustment", feature: null, events: 1, credits: -15 },
  { month: "2026-05", memberUserMongoId: ANA, eventType: "ai_run", feature: "conversation_chat", events: 9, credits: 90 },
];

const setup = () => {
  const calls = [];
  const report = createOrganizationUsageReport({
    now: () => NOW,
    source: {
      async rows(org, from, to) { calls.push(["rows", org, from, to]); return ROWS; },
      async members(org, ids) {
        calls.push(["members", org, ids]);
        // Only people with a membership here: STRANGER and STAFF are not.
        return new Map([
          [ANA, { name: "Ana Planner", email: "ana@example.com", active: true }],
          [BEN, { name: "Ben Idle", email: "ben@example.com", active: true }],
          [LEFT, { name: "Lee Left", email: "lee@example.com", active: false }],
        ].filter(([id]) => id !== LEFT || ids.includes(LEFT)));
      },
    },
  });
  return { report, calls };
};

test("only the Owner and Admins hold usage:read (D4)", () => {
  for (const role of ["owner", "organization_admin"]) assert.equal(hasOrganizationAction([role], "usage:read"), true, role);
  for (const role of ["team_manager", "planner", "viewer", "dxg_producer", "knowledge_editor", "knowledge_approver"]) {
    assert.equal(hasOrganizationAction([role], "usage:read"), false, role);
  }
});

test("months: the last N calendar months ending this one; 6 by default, 1 to 12", () => {
  assert.deepEqual(usageMonths(undefined, NOW), ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]);
  assert.deepEqual(usageMonths("2", new Date("2027-01-03T00:00:00Z")), ["2026-12", "2027-01"]);
  for (const bad of ["0", "13", "x", "1.5", "-1"]) assert.throws(() => usageMonths(bad, NOW), { code: "INVALID_USAGE_RANGE" });
});

test("the report: credits by member, feature and month, proposals by member, corrections without staff details", async () => {
  const { report, calls } = setup();
  const data = await report({ organizationId: ORG, roles: ["owner"] }, {});
  assert.deepEqual(calls[0], ["rows", ORG, "2026-07", "2027-01"]);
  assert.deepEqual(calls[1][2].sort(), [ANA, LEFT, STRANGER].sort(), "staff ids are never looked up");
  assert.equal(data.byMonth.length, 6, "every month, empty ones too");
  assert.deepEqual(data.byMonth.find((m) => m.month === "2026-12"), { month: "2026-12", credits: 40, proposals: 4, adjustedCredits: -15 });
  assert.deepEqual(data.total, { credits: 80, proposals: 4, adjustedCredits: -15 }, "May is outside the window");
  assert.deepEqual(data.byFeature, [
    { feature: "conversation_chat", credits: 50 },
    { feature: "proposal_draft", credits: 25 },
    { feature: "platform_assistant", credits: 5 },
  ]);
  const ana = data.byMember.find((m) => m.name === "Ana Planner");
  assert.deepEqual({ credits: ana.credits, proposals: ana.proposals, active: ana.active }, { credits: 65, proposals: 3, active: true });
  assert.deepEqual(data.byMember.find((m) => m.name === "Lee Left"), { key: data.byMember.find((m) => m.name === "Lee Left").key, name: "Lee Left", email: "lee@example.com", active: false, former: true, credits: 10, proposals: 0 });
  assert.equal(data.byMember.find((m) => m.name === "Ben Idle").credits, 0, "active members with no use are listed");
  const nobody = data.byMember.find((m) => m.key === "unattributed");
  assert.deepEqual({ credits: nobody.credits, proposals: nobody.proposals, name: nobody.name }, { credits: 5, proposals: 1, name: null }, "an id from outside the organization is never named");
  const text = JSON.stringify(data);
  for (const id of [ANA, BEN, LEFT, STRANGER, STAFF]) assert.ok(!text.includes(id), "no user ids");
  assert.doesNotMatch(text, /cost|micros|note/i);
  assert.deepEqual(data.lines.find((line) => line.kind === "adjustment"), { month: "2026-12", member: "RFPilot adjustment", email: null, kind: "adjustment", quantity: 1, credits: -15 });
});

test("other roles are refused, and so is a bad range", async () => {
  const { report } = setup();
  await assert.rejects(report({ organizationId: ORG, roles: ["planner"] }, {}), { code: "FORBIDDEN", status: 403 });
  await assert.rejects(report({ organizationId: ORG, roles: ["organization_admin"] }, { months: "24" }), { code: "INVALID_USAGE_RANGE" });
});

test("GET /usage: the session's organization only; errors without internals", async () => {
  const seen = [];
  const app = express();
  app.use((req, _res, next) => { req.user = { userId: "u1", organizationId: ORG, roles: ["organization_admin"] }; next(); });
  // The route's own guards (authenticate, authorizeAction) are checked by reading the file below.
  const router = createOrganizationUsageRouter(async (member, query) => {
    seen.push({ member, query });
    if (query.months === "boom") throw new Error("pg: relation secret_table");
    return { ok: true };
  });
  const handler = router.stack.find((layer) => layer.route?.path === "/usage").route.stack.at(-1).handle;
  app.get("/usage", handler);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const ok = await fetch(`${base}/usage?months=3&organizationId=64b7f0c2a1b2c3d4e5f60799`);
    assert.equal(ok.status, 200);
    assert.deepEqual(seen[0], { member: { organizationId: ORG, roles: ["organization_admin"] }, query: { months: "3" } });
    const failed = await fetch(`${base}/usage?months=boom`);
    assert.equal(failed.status, 500);
    assert.doesNotMatch(await failed.text(), /secret_table/);
  } finally {
    server.close();
  }
  const source = fs.readFileSync(path.join(__dirname, "..", "routes/organizationUsageRoute.ts"), "utf8");
  assert.match(source, /router\.get\("\/usage", authenticate, authorizeAction\("usage:read"\), reads,/);
  assert.match(fs.readFileSync(path.join(__dirname, "..", "server.ts"), "utf8"), /app\.use\("\/api\/organization", organizationUsageRoutes\);/);
});
