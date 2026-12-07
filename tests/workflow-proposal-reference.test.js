const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createWithWorkflowProposalReference,
  createEnsureWorkflowProposalReference,
} = require("../src/modules/proposalWorkflow/proposalReference");
const proposalAccess = require("../src/modules/identity/application/proposalAccess");
const { ProposalWorkflowError } = require("../src/modules/proposalWorkflow/domain");
const { proposalWorkflowRepository } = require("../src/modules/proposalWorkflow/postgresProposalWorkflowRepository");
const { postgresProposalReferenceRepository } = require("../src/modules/dataFoundation/infrastructure/postgresProposalReferenceRepository");
const Proposal = require("../modal/proposalsModel").default ?? require("../modal/proposalsModel");
const controller = require("../controller/proposalWorkflowController");

/*
 * Production showed "Proposal was not found." above a stepper stuck on
 * "Loading…" for proposals the planner owns, because the workflow joins
 * through rfpilot.proposal_references and had no on-demand repair when that
 * row was missing. Conversations and document sources already repair it.
 */

const proposalId = "6a58a2d07dac2b57c12d5247";
const ctx = {
  organizationMongoId: "6a58a2d07dac2b57c12d5240",
  actorUserMongoId: "6a58a2d07dac2b57c12d5248",
  correlationId: "corr-workflow-reference",
};
const missingReference = () => new ProposalWorkflowError("PROPOSAL_NOT_FOUND", "Proposal was not found.", 404);

test("a missing proposal reference is repaired once, as the requesting user, and the workflow read retried", async () => {
  let attempts = 0;
  const repairs = [];
  const run = createWithWorkflowProposalReference(async (received, proposalMongoId) => {
    repairs.push({ received, proposalMongoId });
  });
  const result = await run(ctx, proposalId, async () => {
    attempts += 1;
    if (attempts === 1) throw missingReference();
    return "workflow";
  });
  assert.equal(result, "workflow");
  assert.equal(attempts, 2);
  assert.deepEqual(repairs, [{ received: ctx, proposalMongoId: proposalId }]);
});

test("other workflow errors pass through without a repair", async () => {
  let repairs = 0;
  const run = createWithWorkflowProposalReference(async () => {
    repairs += 1;
  });
  const invalid = new ProposalWorkflowError("INVALID_WORKFLOW_STEP", "Step must be 1 to 5.", 400);
  await assert.rejects(() => run(ctx, proposalId, async () => { throw invalid; }), invalid);
  assert.equal(repairs, 0);
});

test("a repair that cannot find the proposal keeps the original 404", async () => {
  let attempts = 0;
  const original = missingReference();
  const run = createWithWorkflowProposalReference(async () => {
    throw missingReference();
  });
  await assert.rejects(() => run(ctx, proposalId, async () => { attempts += 1; throw original; }), original);
  assert.equal(attempts, 1);
});

test("a repair blocked by the data foundation reports ORGANIZATION_NOT_READY as 503", async () => {
  const run = createWithWorkflowProposalReference(async () => {
    throw new Error("PostgreSQL user reference is unavailable");
  });
  await assert.rejects(
    () => run(ctx, proposalId, async () => { throw missingReference(); }),
    (error) => error instanceof ProposalWorkflowError && error.code === "ORGANIZATION_NOT_READY" && error.status === 503,
  );
});

const OWNER = "6a58a2d07dac2b57c12d5249";

test("the backfilled reference belongs to the proposal's owner, not to the teammate who opened it", async () => {
  const upserts = [];
  const lookups = [];
  const ensure = createEnsureWorkflowProposalReference({
    findProposal: async (organizationMongoId, proposalMongoId) => {
      lookups.push({ organizationMongoId, proposalMongoId });
      return { _id: proposalMongoId, userId: OWNER, eventName: "Northstar Summit" };
    },
    synchronize: async (input) => {
      upserts.push(input);
      return { kind: "synchronized" };
    },
  });
  await ensure(ctx, proposalId);
  assert.deepEqual(lookups, [{ organizationMongoId: ctx.organizationMongoId, proposalMongoId: proposalId }]);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].ownerUserMongoId, OWNER);
  assert.notEqual(upserts[0].ownerUserMongoId, ctx.actorUserMongoId);
  assert.equal(upserts[0].eventType, "proposal.reference.backfilled");
});

test("a proposal that is gone from the organization is not backfilled", async () => {
  let synchronized = 0;
  const ensure = createEnsureWorkflowProposalReference({
    findProposal: async () => null,
    synchronize: async () => {
      synchronized += 1;
      return { kind: "synchronized" };
    },
  });
  await assert.rejects(() => ensure(ctx, proposalId), (error) => error instanceof ProposalWorkflowError && error.status === 404);
  assert.equal(synchronized, 0);
});

const withWorkflowEnv = (t) => {
  const saved = { flag: process.env.PROPOSAL_WORKFLOW_ENABLED, ai: process.env.AI_ENVIRONMENT };
  process.env.PROPOSAL_WORKFLOW_ENABLED = "true";
  process.env.AI_ENVIRONMENT = "test";
  t.after(() => {
    for (const [key, value] of [["PROPOSAL_WORKFLOW_ENABLED", saved.flag], ["AI_ENVIRONMENT", saved.ai]])
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
};
const stub = (t, target, key, value) => {
  const original = target[key];
  target[key] = value;
  t.after(() => {
    target[key] = original;
  });
};
const call = async (handler, body) => {
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    type() { return this; },
    json(payload) { this.body = payload; return this; },
  };
  await handler(
    {
      user: { organizationId: ctx.organizationMongoId, userId: ctx.actorUserMongoId },
      params: { proposalId },
      headers: { "x-correlation-id": ctx.correlationId },
      body,
    },
    res,
  );
  return res;
};

test("a teammate the access policy lets in gets the workflow, with the reference backfilled for the owner", async (t) => {
  // Production: the editor opened (policy allows team and admins) while the
  // workflow answered "Proposal was not found." because it only knew owners.
  withWorkflowEnv(t);
  const checks = [];
  stub(t, proposalAccess, "checkRequestProposalAccess", async (userId, id, action) => {
    checks.push({ userId, id, action });
    return "allowed";
  });
  let reads = 0;
  const upserts = [];
  stub(t, proposalWorkflowRepository, "read", async () => {
    reads += 1;
    if (!upserts.length) throw missingReference();
    return { workflow: { currentStep: 1 } };
  });
  stub(t, postgresProposalReferenceRepository, "upsertWithOutbox", async (input) => {
    upserts.push(input);
    return { proposalReferenceId: "ref-1", outboxEventId: "evt-1", referenceCreated: true, outboxCreated: true };
  });
  const queries = [];
  stub(t, Proposal, "findOne", (query) => {
    queries.push(query);
    return { lean: async () => ({ _id: proposalId, userId: OWNER, eventName: "Northstar Summit" }) };
  });

  const res = await call(controller.getProposalWorkflow);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data, { workflow: { currentStep: 1 } });
  assert.deepEqual(checks, [{ userId: ctx.actorUserMongoId, id: proposalId, action: "view" }]);
  assert.equal(reads, 2);
  assert.equal(upserts[0].ownerUserMongoId, OWNER);
  // The backfill looks the proposal up by organization, never by the viewer.
  assert.equal(queries[0].userId, undefined);
  assert.equal(queries[0].organizationId, ctx.organizationMongoId);
});

test("moving the step needs edit access, and a refusal is a 403 rather than a 404", async (t) => {
  withWorkflowEnv(t);
  const actions = [];
  stub(t, proposalAccess, "checkRequestProposalAccess", async (_userId, _id, action) => {
    actions.push(action);
    throw new proposalAccess.ProposalAccessDeniedError();
  });
  let writes = 0;
  stub(t, proposalWorkflowRepository, "setStep", async () => {
    writes += 1;
    return {};
  });

  const res = await call(controller.updateProposalWorkflowStep, { step: 2 });

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "PROPOSAL_ACCESS_DENIED");
  assert.deepEqual(actions, ["edit"]);
  assert.equal(writes, 0);
});

test("a proposal outside the organization stays a 404 and touches nothing", async (t) => {
  withWorkflowEnv(t);
  stub(t, proposalAccess, "checkRequestProposalAccess", async () => "not_found");
  let reads = 0;
  stub(t, proposalWorkflowRepository, "read", async () => {
    reads += 1;
    return {};
  });
  const res = await call(controller.getProposalWorkflow);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, "PROPOSAL_NOT_FOUND");
  assert.equal(reads, 0);
});
