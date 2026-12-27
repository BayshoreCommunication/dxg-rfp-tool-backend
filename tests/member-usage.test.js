"use strict";
// Subscriptions phase 5d: one member's usage over time for staff
// (GET /api/v1/admin/organizations/:organizationId/members/:userId/usage).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createStaffMemberManagement, MEMBER_USAGE_MONTHS } = require("../src/modules/staffAccess/application/manageOrganizationMembers");
const { createMemberUsage } = require("../src/modules/usageMetering/application");
const { STAFF_MEMBER_USAGE_AUDIT } = require("../src/modules/staffAccess/domain");

const ORG = "64b7f0c2a1b2c3d4e5f60001";
const USER = "64b7f0c2a1b2c3d4e5f60002";
const STAFF = { adminId: "64b7f0c2a1b2c3d4e5f60702", organizationId: "64b7f0c2a1b2c3d4e5f60799", role: "admin", accountType: "admin", correlationId: "corr" };
const NOW = new Date("2026-12-14T12:00:00Z");
const totals = (credits) => ({ runs: 1, credits, inputTokens: 10, outputTokens: 5, costMicros: 1000 });

const setup = (options = {}) => {
  const calls = [];
  const events = [];
  const service = createStaffMemberManagement({
    directory: {
      async organization(id) { calls.push(["organization", id]); return options.platform ? { id, kind: "customer", staffAccountCount: 1 } : { id, kind: "customer", staffAccountCount: 0 }; },
      async member(org, user) {
        calls.push(["member", org, user]);
        return options.missing ? null : { member: { userId: user, name: "Dana Planner", email: "dana@example.com", roles: ["member"], status: "active", teams: [] }, version: 1 };
      },
    },
    audit: { async append(event) { events.push(event); if (options.auditDown && event.decision === "allowed") throw new Error("audit down"); } },
    usage: {
      async summarize(org, user, window) {
        calls.push(["summarize", org, user, window.from.toISOString(), window.to.toISOString()]);
        return {
          from: window.from.toISOString(), to: window.to.toISOString(), total: totals(30),
          byFeature: [{ feature: "extraction", ...totals(30) }],
          byMonth: [{ month: "2026-11", ...totals(10) }, { month: "2026-12", ...totals(20) }],
          unratedRuns: 0, unpricedModels: [], unsettledAttempts: 0,
        };
      },
      async proposalsByMonth(org, user) { calls.push(["proposals", org, user]); return new Map([["2026-01", 2], ["2026-12", 1]]); },
    },
    now: () => NOW,
  });
  return { service, calls, events };
};

test("twelve months, oldest first, with credits, runs and proposals; recorded in the staff organization", async () => {
  const { service, calls, events } = setup();
  const result = await service.memberUsage(STAFF, ORG, USER);
  assert.equal(result.months.length, MEMBER_USAGE_MONTHS);
  assert.deepEqual([result.months[0].month, result.months[11].month], ["2026-01", "2026-12"]);
  assert.deepEqual(result.months[0], { month: "2026-01", runs: 0, credits: 0, inputTokens: 0, outputTokens: 0, costMicros: 0, proposalsCreated: 2 });
  assert.equal(result.months[11].credits, 20);
  assert.deepEqual(result.total, { ...totals(30), proposalsCreated: 3 });
  assert.deepEqual(result.member, { userId: USER, name: "Dana Planner", status: "active" });
  assert.doesNotMatch(JSON.stringify(result), /@/, "no email");
  assert.deepEqual(calls.find(([name]) => name === "summarize"), ["summarize", ORG, USER, "2026-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"]);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].organizationId, events[0].action, events[0].decision, events[0].targetId], [STAFF.organizationId, STAFF_MEMBER_USAGE_AUDIT.read, "allowed", USER]);
});

test("refusals read no usage and leave one denied event; a non-staff caller leaves none", async () => {
  for (const [options, org, user, code] of [[{}, "nope", USER, "INVALID_ORGANIZATION_ID"], [{}, ORG, "nope", "INVALID_MEMBER_ID"], [{ missing: true }, ORG, USER, "MEMBER_NOT_FOUND"], [{ platform: true }, ORG, USER, "ORGANIZATION_NOT_MANAGEABLE"]]) {
    const { service, calls, events } = setup(options);
    await assert.rejects(service.memberUsage(STAFF, org, user), { code });
    assert.equal(calls.some(([name]) => name === "summarize" || name === "proposals"), false, code);
    assert.deepEqual(events.map((event) => event.decision), ["denied"], code);
  }
  const { service, events } = setup();
  await assert.rejects(service.memberUsage({ ...STAFF, accountType: "planner" }, ORG, USER), { code: "STAFF_ACCESS_FORBIDDEN" });
  assert.equal(events.length, 0);
});

test("an audit failure fails the read", async () => {
  await assert.rejects(setup({ auditDown: true }).service.memberUsage(STAFF, ORG, USER), /audit down/);
});

test("the member summary counts only that member's runs of the organization in the window", async () => {
  const run = (actorUserMongoId, tokens) => ({
    feature: "extraction", runId: `${actorUserMongoId}-${tokens}`, actorUserMongoId,
    startedAt: new Date("2026-12-02T00:00:00Z"), succeededAt: new Date("2026-12-02T00:00:00Z"), attempts: 1, unsettledAttempts: 0,
    succeededInputTokens: tokens, succeededOutputTokens: tokens, parts: [{ model: "m", billedInputTokens: tokens, billedOutputTokens: tokens }],
  });
  const asked = [];
  const reader = createMemberUsage({ async load(input) { asked.push(input); return { runs: [run(USER, 5), run("someone-else", 7)], rules: [], prices: [], balances: [], reservedCredits: 0 }; } });
  const window = { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2027-01-01T00:00:00Z") };
  const summary = await reader.summarize(ORG, USER, window);
  assert.deepEqual(asked, [{ organizationMongoId: ORG, ...window }]);
  assert.equal(summary.total.runs, 1);
  assert.equal(summary.total.inputTokens, 5, "only the member's run");
  assert.equal("byMember" in summary, false);
});

test("the route is a staff GET on the content read limit", () => {
  const route = fs.readFileSync(path.join(__dirname, "..", "routes/adminOrganizationMembersRoute.ts"), "utf8");
  assert.match(route, /router\.get\("\/admin\/organizations\/:organizationId\/members\/:userId\/usage", \.\.\.staff, staffContentReads, controller\.usage\)/);
});
