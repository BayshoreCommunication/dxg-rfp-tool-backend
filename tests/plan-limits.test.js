"use strict";
// Subscriptions phase 2c: the limit rules, the switches and the refusal body (unit level; the
// database checks are in tests-integration/plan-limits.test.ts).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const limits = require("../src/modules/entitlements/domain/limits");
const plans = require("../src/modules/entitlements/domain/plans");
const { builtInCatalog } = require("../src/modules/entitlements/domain/planCatalog");

const root = path.join(__dirname, "..");
const monthly = (proposals, enforcement) => {
  const base = builtInCatalog({});
  const starter = {
    key: "starter", name: "Starter", version: 1, visibility: "public", sortOrder: 1, retired: false, allowancePeriod: "monthly",
    limits: { proposals, aiCredits: 100, seats: 3, teams: 1 }, features: base.plans.get("free_trial").features,
  };
  const catalog = { ...base, plans: new Map([...base.plans, ["starter", starter]]), versions: new Map([["starter", new Map([[1, starter]])]]) };
  return enforcement ? { ...catalog, enforcement } : catalog;
};
const ENFORCE = new Map(limits.ENFORCEMENT_GATES.map((gate) => [gate, "enforce"]));
const AT = new Date("2026-12-14T10:00:00Z");

test("every switch starts report_only; a missing switch is report_only", () => {
  assert.equal(limits.modeOf(undefined, "seats"), "report_only");
  assert.equal(limits.modeOf(new Map([["seats", "enforce"]]), "seats"), "enforce");
  assert.equal(limits.modeOf(new Map([["seats", "anything"]]), "seats"), "report_only");
  assert.deepEqual([...limits.REPORT_ONLY.values()].filter((m) => m !== "report_only"), []);
});

test("the features enforced before phase 2c have no switch", () => {
  assert.equal(limits.featureModeOf(ENFORCE, "vendorResponses"), "always");
  assert.equal(limits.featureModeOf(undefined, "proposalIntelligence"), "always");
  assert.equal(limits.featureModeOf(undefined, "assistant"), "report_only");
  assert.equal(limits.featureModeOf(ENFORCE, "support"), "enforce");
});

test("limitVerdict: unlimited never over, zero refuses, existing usage over a lowered limit is kept", () => {
  const plan = { limits: { proposals: null, aiCredits: 0, seats: 3, teams: 1 } };
  assert.equal(limits.limitVerdict(plan, "proposals", 1e6, 1).over, false);
  assert.equal(limits.limitVerdict(plan, "aiCredits", 0, 1).over, true);
  assert.equal(limits.limitVerdict(plan, "seats", 2, 1).over, false);
  assert.equal(limits.limitVerdict(plan, "seats", 3, 1).over, true);
  assert.equal(limits.limitVerdict(plan, "seats", -5, 1).used, 0);
});

test("the period is the UTC month for a monthly allowance, lifetime otherwise", () => {
  assert.equal(limits.periodKey(new Date("2026-12-31T23:59:59Z")), "2026-12");
  assert.equal(limits.periodKey(new Date("2027-01-01T00:00:00Z")), "2027-01");
  assert.equal(limits.allowancePeriodOf({ allowancePeriod: "monthly" }, AT), "2026-12");
  assert.equal(limits.allowancePeriodOf({ allowancePeriod: "lifetime" }, AT), "lifetime");
});

test("a monthly proposal allowance counts this month only, and refuses only on enforce", () => {
  const org = { plan: "starter", planVersion: 1, proposalsCreated: 50, proposalPeriod: { key: "2026-12", count: 5 } };
  assert.equal(plans.proposalsUsedOf(org, monthly(5), AT), 5);
  assert.equal(plans.canCreateProposal(org, monthly(5), AT), true, "report_only lets it through");
  assert.equal(plans.canCreateProposal(org, monthly(5, ENFORCE), AT), false);
  const lastMonth = { ...org, proposalPeriod: { key: "2026-11", count: 5 } };
  assert.equal(plans.proposalsUsedOf(lastMonth, monthly(5), AT), 0, "a new month starts at zero");
  assert.equal(plans.canCreateProposal(lastMonth, monthly(5, ENFORCE), AT), true);
});

test("a lifetime proposal allowance is enforced whatever the switch says", () => {
  const catalog = builtInCatalog({});
  const org = { plan: "free_trial", proposalsCreated: 2 };
  assert.equal(plans.canCreateProposal(org, catalog, AT), false);
  assert.equal(plans.canCreateProposal({ ...org, kind: "legacy_holding" }, catalog, AT), true);
});

test("one refusal body for every limit, keeping the ORG-601 fields", () => {
  const error = new plans.PlanLimitReachedError("starter", 3, 3, "seats", "lifetime");
  assert.equal(error.code, "PLAN_LIMIT_REACHED");
  assert.equal(error.status, 403);
  assert.match(error.message, /3 seats/);
  assert.match(new plans.PlanLimitReachedError("starter", 100, 100, "aiCredits", "2026-12").message, /100 AI credits .* this month/);
  assert.match(new plans.PlanLimitReachedError("free_trial", 2, 2).message, /2 proposals and your organization has created 2/);
  const gate = fs.readFileSync(path.join(root, "src/modules/entitlements/http/planGate.ts"), "utf8");
  for (const field of ["limit: error.limit", "created: error.created", "limitKey: error.limitKey", "used: error.created", "allowed: error.limit", "period: error.period"]) {
    assert.ok(gate.includes(field), field);
  }
});

test("each check runs where it should, and records what it decided", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  assert.match(read("src/modules/liveAi/attemptLedger.ts"), /lockRun\(c, ctx\);[\s\S]*checkCredits\(c,/);
  assert.match(read("src/modules/invitations/infrastructure/mongoInvitationAcceptance.ts"), /checkOrganizationLimit\(\{[\s\S]*key: "seats"/);
  assert.match(read("src/modules/organizationMembers/infrastructure/mongoMembershipStore.ts"), /withTransaction[\s\S]*key: "seats"/);
  assert.match(read("src/modules/teams/infrastructure/mongoTeamRepository.ts"), /withTransaction[\s\S]*key: "teams"/);
  const limitsCode = read("src/modules/entitlements/infrastructure/mongoOrganizationLimits.ts");
  assert.match(limitsCode, /\$inc: \{ limitSerial: 1 \}/, "the seat and team checks conflict per organization");
  assert.match(read("modal/organizationModel.ts"), /limitSerial: \{ type: Number/, "the schema keeps the $inc (strict mode drops unknown paths)");
  assert.match(read("src/modules/entitlements/infrastructure/postgresCreditLimit.ts"), /pg_advisory_xact_lock\(hashtextextended\('rfpilot\.credit-check:'/);
});

test("migration 070: switches start report_only, events are append-only tenant rows, monthly publishes", () => {
  const up = fs.readFileSync(path.join(root, "migrations/postgres/070_plan_limit_enforcement.up.sql"), "utf8");
  const down = fs.readFileSync(path.join(root, "migrations/postgres/070_plan_limit_enforcement.down.sql"), "utf8");
  assert.match(up, /mode text NOT NULL DEFAULT 'report_only'/);
  assert.doesNotMatch(up, /INSERT INTO rfpilot\.plan_enforcement\(gate, mode\)/);
  assert.match(up, /plan_limit_events is append-only/);
  assert.match(up, /CREATE POLICY tenant_plan_limit_events[\s\S]*WITH CHECK \(organization_id = rfpilot\.current_organization_id\(\)\)/);
  assert.doesNotMatch(up.split("CREATE OR REPLACE FUNCTION rfpilot.catalog_publish")[1], /monthly version cannot be published/);
  assert.match(up, /REVOKE EXECUTE ON FUNCTION rfpilot\.catalog_set_enforcement\(text,text,text,text\) FROM PUBLIC/);
  assert.match(down, /DROP TABLE IF EXISTS rfpilot\.plan_limit_events/);
  assert.match(down, /DROP POLICY IF EXISTS tenant_reads_own_organization_by_id/);
  const move = fs.readFileSync(path.join(root, "src/modules/tenancy/postgresTenantMove.ts"), "utf8");
  assert.ok(move.includes('"plan_enforcement", "plan_limit_events"'));
});

test("the credit check: report_only hands the event back, enforce throws, a call with no reserve needs a credit left", async () => {
  const { checkCredits } = require("../src/modules/entitlements/infrastructure/postgresCreditLimit");
  const client = (consumed, adjusted, held) => ({
    async query(sql) {
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (sql.includes("usage_balances")) return { rows: [{ consumed: String(consumed), adjusted: String(adjusted) }] };
      if (sql.includes("ai_provider_attempts")) return { rows: [{ held: String(held) }] };
      throw new Error(`unexpected query: ${sql}`);
    },
  });
  const plan = (enforced) => ({ organizationMongoId: "a".repeat(24), planKey: "starter", planVersion: 1, aiCredits: 100, monthly: true, period: "2026-12", enforced });
  const input = (reserving) => ({ organizationId: "00000000-0000-0000-0000-000000000001", reserving, memberUserMongoId: null });
  // 90 consumed + 5 held, 10 more fits only with the adjustment.
  assert.equal(await checkCredits(client(90, 5, 5), plan(true), input(10)), null);
  const reported = await checkCredits(client(90, 0, 5), plan(false), input(10));
  assert.deepEqual([reported.gate, reported.enforced, reported.used, reported.allowed, reported.period], ["aiCredits", false, 95, 100, "2026-12"]);
  await assert.rejects(checkCredits(client(90, 0, 5), plan(true), input(10)), (e) =>
    e instanceof plans.PlanLimitReachedError && e.limitKey === "aiCredits" && e.event.enforced === true);
  // No reserve: allowed while a credit is left, refused once none is.
  assert.equal(await checkCredits(client(99, 0, 0), plan(true), input(0)), null);
  await assert.rejects(checkCredits(client(100, 0, 0), plan(true), input(0)));
  // A negative adjustment never makes the allowance negative.
  await assert.rejects(checkCredits(client(0, -500, 0), plan(true), input(0)));
});

test("limit events are recorded at most once per organization, check and outcome in ten minutes", async () => {
  const source = fs.readFileSync(path.join(root, "src/modules/entitlements/infrastructure/postgresPlanLimitEvents.ts"), "utf8");
  assert.match(source, /EVENT_EVERY_MS = 10 \* 60_000/);
  assert.match(source, /if \(!due\(event\)\) continue;/);
  const ledger = fs.readFileSync(path.join(root, "src/modules/liveAi/attemptLedger.ts"), "utf8");
  assert.match(ledger, /loadCreditPlan\(ctx\.organizationId\);[\s\S]*recordAttempt\(/, "the plan is read before the attempt transaction");
  assert.match(ledger, /if \(overAllowance\) await recordPlanLimitEvents/, "report_only is recorded after the commit");
  const held = fs.readFileSync(path.join(root, "src/modules/usageMetering/usageLedger.ts"), "utf8");
  assert.match(held, /state = 'succeeded' AND a\.charged_credits IS NULL/);
  assert.match(held, /CASE WHEN g\.per_run THEN g\.largest ELSE g\.total END/);
});
