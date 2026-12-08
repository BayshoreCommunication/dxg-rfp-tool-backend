const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");

const root = path.join(__dirname, "..");
const {
  creditsFor,
  costFor,
  ruleFor,
  summarizeUsage,
  usageWindow,
  UsageMeteringError,
} = require("../src/modules/usageMetering/domain");
const { createOrganizationUsage } = require("../src/modules/usageMetering/application");

const at = (iso) => new Date(iso);
const ALICE = "aaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "bbbbbbbbbbbbbbbbbbbbbbbb";
const ORG = "cccccccccccccccccccccccc";

// model, billedInputTokens and billedOutputTokens are shorthand for a run on one model.
const run = (over = {}) => {
  const { model = "gpt-test", billedInputTokens = 1500, billedOutputTokens = 500, ...rest } = over;
  return {
    feature: "conversation_chat",
    runId: "r1",
    actorUserMongoId: ALICE,
    startedAt: at("2026-12-03T10:00:00Z"),
    succeededAt: at("2026-12-03T10:00:05Z"),
    attempts: 1,
    unsettledAttempts: 0,
    succeededInputTokens: 1500,
    succeededOutputTokens: 500,
    parts: [{ model, billedInputTokens, billedOutputTokens }],
    ...rest,
  };
};

const rule = (over = {}) => ({
  organizationScoped: false,
  feature: "conversation_chat",
  unit: "run",
  credits: 10,
  effectiveFrom: at("2026-01-01T00:00:00Z"),
  ...over,
});

const price = { model: "gpt-test", inputMicrosPerMillion: 400_000, outputMicrosPerMillion: 1_600_000, effectiveFrom: at("2026-01-01T00:00:00Z") };

test("a run rule charges once per succeeded run, however many attempts it took", () => {
  assert.equal(creditsFor(run({ attempts: 3 }), rule()), 10);
});

test("a run with no succeeded attempt costs no credits", () => {
  assert.equal(creditsFor(run({ succeededAt: null }), rule()), 0);
  assert.equal(creditsFor(run(), null), 0);
});

test("a token rule charges for the succeeded attempts' tokens only", () => {
  const r = run({ feature: "proposal_context", succeededInputTokens: 3000, succeededOutputTokens: 1000, billedInputTokens: 9000 });
  assert.equal(creditsFor(r, rule({ feature: "proposal_context", unit: "thousand_tokens", credits: 1 })), 4);
});

test("the organization's own rule wins over the platform rule, and rates are versioned by date", () => {
  const rules = [
    rule({ credits: 10 }),
    rule({ credits: 12, effectiveFrom: at("2026-12-10T00:00:00Z") }),
    rule({ organizationScoped: true, credits: 5, effectiveFrom: at("2026-12-05T00:00:00Z") }),
  ];
  assert.equal(ruleFor(rules, "conversation_chat", at("2026-12-01T00:00:00Z")).credits, 10);
  assert.equal(ruleFor(rules, "conversation_chat", at("2026-12-06T00:00:00Z")).credits, 5);
  assert.equal(ruleFor(rules, "conversation_chat", at("2026-12-20T00:00:00Z")).credits, 5);
  assert.equal(ruleFor([rule({ effectiveFrom: at("2027-01-01T00:00:00Z") })], "conversation_chat", at("2026-12-01T00:00:00Z")), null);
});

test("provider cost counts every attempt's tokens and is null when the model has no price", () => {
  const r = run({ billedInputTokens: 1_000_000, billedOutputTokens: 500_000, succeededInputTokens: 0, succeededOutputTokens: 0 });
  assert.equal(costFor(r, [price]), 400_000 + 800_000);
  assert.equal(costFor(r, []), null);
  assert.equal(costFor(run({ billedInputTokens: 0, billedOutputTokens: 0 }), []), 0);
});

test("the summary splits credits by feature, member and month and flags missing rules and prices", () => {
  const summary = summarizeUsage({
    from: at("2026-11-01T00:00:00Z"),
    to: at("2027-01-01T00:00:00Z"),
    runs: [
      run({ runId: "a" }),
      run({ runId: "b", actorUserMongoId: BOB, startedAt: at("2026-11-20T00:00:00Z"), succeededAt: at("2026-11-20T00:00:02Z") }),
      run({ runId: "c", feature: "proposal_draft", succeededInputTokens: 2500, succeededOutputTokens: 0, model: "unpriced" }),
      run({ runId: "d", succeededAt: null }),
    ],
    rules: [rule()],
    prices: [price],
  });
  assert.equal(summary.total.runs, 4);
  // proposal_draft has no rule, so run c is unrated; run d never succeeded.
  assert.equal(summary.total.credits, 20);
  assert.equal(summary.total.costMicros, null);
  assert.deepEqual(summary.unpricedModels, ["unpriced"]);
  assert.equal(summary.unratedRuns, 1);
  assert.deepEqual(summary.byMember.map((m) => [m.actorUserMongoId, m.credits]), [[ALICE, 10], [BOB, 10]]);
  assert.deepEqual(summary.byMonth.map((m) => [m.month, m.credits]), [["2026-11", 10], ["2026-12", 10]]);
  assert.deepEqual(summary.byFeature.map((f) => f.feature), ["conversation_chat", "proposal_draft"]);
});

test("a run on two models is charged once and priced per model; unsettled attempts are reported", () => {
  const twoModels = run({
    attempts: 3,
    unsettledAttempts: 1,
    parts: [
      { model: "gpt-test", billedInputTokens: 1_000_000, billedOutputTokens: 0 },
      { model: "gpt-other", billedInputTokens: 0, billedOutputTokens: 1_000_000 },
    ],
  });
  const other = { ...price, model: "gpt-other", outputMicrosPerMillion: 2_000_000 };
  assert.equal(costFor(twoModels, [price, other]), 400_000 + 2_000_000);
  assert.equal(costFor(twoModels, [price]), null);
  const summary = summarizeUsage({ from: at("2026-12-01T00:00:00Z"), to: at("2027-01-01T00:00:00Z"), runs: [twoModels], rules: [rule()], prices: [price] });
  assert.equal(summary.total.runs, 1);
  assert.equal(summary.total.credits, 10);
  assert.deepEqual(summary.unpricedModels, ["gpt-other"]);
  assert.equal(summary.unsettledAttempts, 1);
});

test("credits are whole per run, so breakdowns add up to the total", () => {
  const summary = summarizeUsage({
    from: at("2026-12-01T00:00:00Z"),
    to: at("2027-01-01T00:00:00Z"),
    runs: [
      run({ runId: "p", feature: "proposal_draft", succeededInputTokens: 400, succeededOutputTokens: 0 }),
      run({ runId: "q", feature: "proposal_draft", actorUserMongoId: BOB, succeededInputTokens: 400, succeededOutputTokens: 0 }),
    ],
    rules: [rule({ feature: "proposal_draft", unit: "thousand_tokens", credits: 1 })],
    prices: [price],
  });
  assert.equal(summary.total.credits, 2);
  assert.equal(summary.byMember.reduce((sum, m) => sum + m.credits, 0), summary.total.credits);
});

test("partial credits round up to a whole credit", () => {
  const summary = summarizeUsage({
    from: at("2026-12-01T00:00:00Z"),
    to: at("2027-01-01T00:00:00Z"),
    runs: [run({ feature: "proposal_draft", succeededInputTokens: 1001, succeededOutputTokens: 0 })],
    rules: [rule({ feature: "proposal_draft", unit: "thousand_tokens", credits: 1 })],
    prices: [price],
  });
  assert.equal(summary.total.credits, 2);
});

test("the usage window defaults to the current month and rejects bad or oversized ranges", () => {
  const now = at("2026-12-08T15:00:00Z");
  const def = usageWindow(undefined, undefined, now);
  assert.equal(def.from.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(def.to.toISOString(), "2027-01-01T00:00:00.000Z");
  const day = usageWindow("2026-12-01", "2026-12-01", now);
  assert.equal(day.to.toISOString(), "2026-12-02T00:00:00.000Z");
  for (const [from, to] of [["12/01/2026", undefined], ["2026-12-05", "2026-12-01"], ["2025-01-01", "2026-12-01"], ["2026-02-31", undefined]]) {
    assert.throws(() => usageWindow(from, to, now), UsageMeteringError, `${from}..${to}`);
  }
});

const staff = { adminId: "s", organizationId: "o", role: "admin", accountType: "admin", correlationId: "c" };
const fakeRepo = (seen) => ({
  load: async (input) => {
    seen.push(input);
    return { runs: [run(), run({ runId: "x", actorUserMongoId: BOB }), run({ runId: "y", actorUserMongoId: null })], rules: [rule()], prices: [price] };
  },
});
const fakeMembers = (exists = true) => ({
  exists: async () => exists,
  namesOf: async (_org, ids) => new Map(ids.filter((id) => id === ALICE).map((id) => [id, { name: "Alice", email: "alice@example.test" }])),
});

test("staff get an organization's usage with member names; unknown and system members stay unnamed", async () => {
  const seen = [];
  const usage = createOrganizationUsage(fakeRepo(seen), fakeMembers());
  const result = await usage.get(staff, ORG, { from: "2026-12-01", to: "2026-12-31" });
  assert.equal(seen[0].organizationMongoId, ORG);
  assert.equal(result.organizationId, ORG);
  assert.equal(result.total.credits, 30);
  const alice = result.byMember.find((m) => m.actorUserMongoId === ALICE);
  assert.deepEqual([alice.name, alice.email], ["Alice", "alice@example.test"]);
  assert.equal(result.byMember.find((m) => m.actorUserMongoId === BOB).name, null);
  assert.equal(result.byMember.find((m) => m.actorUserMongoId === null).name, null);
});

test("only staff accounts read usage, for a valid and existing organization", async () => {
  const usage = createOrganizationUsage(fakeRepo([]), fakeMembers());
  await assert.rejects(usage.get({ ...staff, accountType: "user" }, ORG, {}), (e) => e.status === 403);
  await assert.rejects(usage.get({ ...staff, role: "customer" }, ORG, {}), (e) => e.status === 403);
  await assert.rejects(usage.get(staff, "not-an-id", {}), (e) => e.code === "INVALID_ORGANIZATION_ID");
  await assert.rejects(createOrganizationUsage(fakeRepo([]), fakeMembers(false)).get(staff, ORG, {}), (e) => e.status === 404);
});

test("migration 066 records the acting member and keeps rates append-only under tenant RLS", () => {
  const up = fs.readFileSync(path.join(root, "migrations/postgres/066_usage_metering.up.sql"), "utf8");
  for (const value of [
    "ADD COLUMN requested_by_external_user_id varchar(24)",
    "CREATE TABLE rfpilot.credit_rules",
    "CREATE TABLE rfpilot.ai_model_prices",
    "BEFORE UPDATE OR DELETE ON rfpilot.credit_rules",
    "BEFORE UPDATE OR DELETE ON rfpilot.ai_model_prices",
    "ALTER TABLE rfpilot.credit_rules FORCE ROW LEVEL SECURITY",
    "ALTER TABLE rfpilot.ai_model_prices FORCE ROW LEVEL SECURITY",
    "CREATE POLICY tenant_read_credit_rules ON rfpilot.credit_rules FOR SELECT",
    "CREATE POLICY tenant_read_ai_model_prices ON rfpilot.ai_model_prices FOR SELECT",
  ])
    assert.ok(up.includes(value), value);
  assert.ok(fs.existsSync(path.join(root, "migrations/postgres/066_usage_metering.down.sql")));
});

test("every live AI call site passes the acting member to the attempt ledger", () => {
  const ledger = fs.readFileSync(path.join(root, "src/modules/liveAi/attemptLedger.ts"), "utf8");
  assert.match(ledger, /requested_by_external_user_id\) VALUES/);
  const sites = {
    "src/modules/proposalContext/postgresProposalContextRepository.ts": /actorUserMongoId:run\.actor_external_user_id/g,
    "src/modules/proposalDraft/postgresProposalDraftRepository.ts": /actorUserMongoId: meta\.actor_external_user_id/g,
    "src/modules/vendorAnalysis/postgresVendorAnalysisRepository.ts": /actorUserMongoId:meta\.actor_external_user_id/g,
    "src/modules/vendorIntelligence/postgresVendorIntelligenceRepository.ts": /actorUserMongoId: loaded\.run\.actor_external_user_id/g,
    "src/modules/conversations/chatReply.ts": /actorUserMongoId: ctx\.actorUserMongoId/g,
    "src/modules/platformAssistant/openAiAssistantProvider.ts": /actorUserMongoId: options\.context\.actorUserMongoId/g,
  };
  for (const [file, pattern] of Object.entries(sites)) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const runTypes = (source.match(/runType: ?"[a-z_]+"/g) ?? []).length;
    const actors = (source.match(pattern) ?? []).length;
    assert.ok(actors >= 1, `${file} must pass the acting member`);
    assert.ok(actors >= runTypes, `${file}: every ledger context must name the member`);
  }
});

test("per-model rows fold into one run whose member started its first attempt", () => {
  const { runsFromParts } = require("../src/modules/usageMetering/postgresUsageRepository");
  const row = (over) => ({
    run_type: "vendor_requirement_facts", run_id: "r", model: "m1", requester: BOB, first_attempt: 2,
    started_at: at("2026-12-03T10:05:00Z"), succeeded_at: null, attempts: 1, unsettled: 0,
    s_in: "0", s_out: "0", b_in: "10", b_out: "5", ...over,
  });
  const runs = runsFromParts([
    row({}),
    row({ model: "m2", requester: ALICE, first_attempt: 1, started_at: at("2026-12-03T10:00:00Z"), succeeded_at: at("2026-12-03T10:01:00Z"), s_in: "100", unsettled: 1 }),
    row({ run_type: "not_a_feature" }),
  ]);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].actorUserMongoId, ALICE);
  assert.equal(runs[0].attempts, 2);
  assert.equal(runs[0].unsettledAttempts, 1);
  assert.equal(runs[0].succeededInputTokens, 100);
  assert.equal(runs[0].startedAt.toISOString(), "2026-12-03T10:00:00.000Z");
  assert.deepEqual(runs[0].parts.map((p) => p.model), ["m1", "m2"]);
});
