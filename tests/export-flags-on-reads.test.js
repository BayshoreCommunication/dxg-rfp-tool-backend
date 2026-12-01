const test = require("node:test");
const assert = require("node:assert/strict");

/*
 * The dashboard shows a download control only when the read it already makes
 * says the export is served here. Before, the control rendered regardless and a
 * click in production landed on a raw 503 JSON page.
 */

const { proposalDraftRepository } = require("../src/modules/proposalDraft/postgresProposalDraftRepository");
const { investmentRepository } = require("../src/modules/investment/postgresInvestmentRepository");
const { vendorAnalysisRepository } = require("../src/modules/vendorAnalysis/postgresVendorAnalysisRepository");
const draftController = require("../controller/proposalDraftController");
const investmentController = require("../controller/investmentController");
const vendorAnalysisController = require("../controller/vendorAnalysisController");

const PROPOSAL = "a".repeat(24);
const RESPONSE = "b".repeat(24);
const RUN = "11111111-2222-3333-4444-555555555555";

const FLAGS = [
  "AI_ENVIRONMENT",
  "PROPOSAL_DRAFT_ENABLED",
  "INVESTMENT_GUIDANCE_ENABLED",
  "VENDOR_ANALYSIS_ENABLED",
  "PROPOSAL_EXPORT_ENABLED",
  "INVESTMENT_EXPORT_ENABLED",
  "VENDOR_ANALYSIS_EXPORT_ENABLED",
];

const withEnv = async (overrides, fn) => {
  const saved = Object.fromEntries(FLAGS.map((key) => [key, process.env[key]]));
  try {
    for (const key of FLAGS) delete process.env[key];
    Object.assign(process.env, {
      AI_ENVIRONMENT: "test",
      PROPOSAL_DRAFT_ENABLED: "true",
      INVESTMENT_GUIDANCE_ENABLED: "true",
      VENDOR_ANALYSIS_ENABLED: "true",
      ...overrides,
    });
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const stub = (target, method, impl) => {
  const original = target[method];
  target[method] = impl;
  return () => {
    target[method] = original;
  };
};

const call = async (handler, req) => {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    type() {
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await handler(
    {
      user: { organizationId: "c".repeat(24), userId: "d".repeat(24) },
      headers: {},
      query: {},
      path: "",
      ...req,
    },
    res,
  );
  return res;
};

test("draft reads say whether the proposal export is served, off by default", async (t) => {
  t.after(stub(proposalDraftRepository, "read", async () => ({ run: { id: RUN }, sections: [] })));
  const latest = { params: { proposalId: PROPOSAL } };

  const off = await withEnv({}, () => call(draftController.latestProposalDraft, latest));
  assert.equal(off.statusCode, 200);
  assert.deepEqual(off.body.data, { run: { id: RUN }, sections: [], exportEnabled: false });

  const loose = await withEnv({ PROPOSAL_EXPORT_ENABLED: "TRUE" }, () =>
    call(draftController.latestProposalDraft, latest),
  );
  assert.equal(loose.body.data.exportEnabled, false, "only the exact string true turns it on");

  const on = await withEnv({ PROPOSAL_EXPORT_ENABLED: "true" }, () =>
    call(draftController.readProposalDraft, { params: { proposalId: PROPOSAL, runId: RUN } }),
  );
  assert.equal(on.body.data.exportEnabled, true);
});

test("investment reads say whether the estimate export is served", async (t) => {
  const report = { id: "r1", currency: "USD" };
  t.after(stub(investmentRepository, "latest", async () => report));
  t.after(stub(investmentRepository, "generate", async () => report));
  const req = { params: { proposalId: PROPOSAL } };

  const off = await withEnv({}, () => call(investmentController.latestInvestmentGuidance, req));
  assert.deepEqual(off.body.data, { ...report, exportEnabled: false });

  const on = await withEnv({ INVESTMENT_EXPORT_ENABLED: "true" }, () =>
    call(investmentController.generateInvestmentGuidance, req),
  );
  assert.equal(on.statusCode, 201);
  assert.equal(on.body.data.exportEnabled, true);
});

test("an absent investment report stays absent rather than becoming a bare flag", async (t) => {
  t.after(stub(investmentRepository, "latest", async () => null));
  const res = await withEnv({ INVESTMENT_EXPORT_ENABLED: "true" }, () =>
    call(investmentController.latestInvestmentGuidance, { params: { proposalId: PROPOSAL } }),
  );
  assert.equal(res.body.data, null);
});

test("vendor analysis reads say whether the review export is served", async (t) => {
  t.after(stub(vendorAnalysisRepository, "read", async () => ({ run: { id: RUN }, findings: [], evidence: [] })));
  const req = { params: { responseId: RESPONSE, runId: RUN }, query: { proposalId: PROPOSAL } };

  const off = await withEnv({}, () => call(vendorAnalysisController.latestVendorAnalysis, req));
  assert.equal(off.body.data.exportEnabled, false);

  const on = await withEnv({ VENDOR_ANALYSIS_EXPORT_ENABLED: "true" }, () =>
    call(vendorAnalysisController.readVendorAnalysis, req),
  );
  assert.equal(on.body.data.exportEnabled, true);
});
