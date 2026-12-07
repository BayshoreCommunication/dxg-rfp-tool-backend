const test = require("node:test");
const assert = require("node:assert/strict");
const { createWithWorkflowProposalReference } = require("../src/modules/proposalWorkflow/proposalReference");
const { ProposalWorkflowError } = require("../src/modules/proposalWorkflow/domain");
const { ConversationError } = require("../src/modules/conversations/domain");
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

test("a repair that cannot find the owned proposal keeps the original 404", async () => {
  let attempts = 0;
  const original = missingReference();
  const run = createWithWorkflowProposalReference(async () => {
    throw new ConversationError("PROPOSAL_NOT_FOUND", "Proposal was not found.", 404);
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

test("the workflow endpoint backfills the reference for an owned proposal and answers 200", async (t) => {
  const saved = { flag: process.env.PROPOSAL_WORKFLOW_ENABLED, ai: process.env.AI_ENVIRONMENT };
  process.env.PROPOSAL_WORKFLOW_ENABLED = "true";
  process.env.AI_ENVIRONMENT = "test";
  t.after(() => {
    for (const [key, value] of [["PROPOSAL_WORKFLOW_ENABLED", saved.flag], ["AI_ENVIRONMENT", saved.ai]])
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  let reads = 0;
  const upserts = [];
  const originals = {
    read: proposalWorkflowRepository.read,
    upsert: postgresProposalReferenceRepository.upsertWithOutbox,
    findOne: Proposal.findOne,
  };
  t.after(() => {
    proposalWorkflowRepository.read = originals.read;
    postgresProposalReferenceRepository.upsertWithOutbox = originals.upsert;
    Proposal.findOne = originals.findOne;
  });
  proposalWorkflowRepository.read = async () => {
    reads += 1;
    if (!upserts.length) throw missingReference();
    return { workflow: { currentStep: 1 } };
  };
  postgresProposalReferenceRepository.upsertWithOutbox = async (input) => {
    upserts.push(input);
    return { proposalReferenceId: "ref-1", outboxEventId: "evt-1", referenceCreated: true, outboxCreated: true };
  };
  const ownershipQueries = [];
  Proposal.findOne = (query) => {
    ownershipQueries.push(query);
    return { lean: async () => ({ _id: proposalId, eventName: "Northstar Summit" }) };
  };

  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    type() { return this; },
    json(body) { this.body = body; return this; },
  };
  await controller.getProposalWorkflow(
    {
      user: { organizationId: ctx.organizationMongoId, userId: ctx.actorUserMongoId },
      params: { proposalId },
      headers: { "x-correlation-id": ctx.correlationId },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data, { workflow: { currentStep: 1 } });
  assert.equal(reads, 2);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].eventType, "proposal.reference.backfilled");
  assert.equal(upserts[0].ownerUserMongoId, ctx.actorUserMongoId);
  // Ownership is re-checked in MongoDB before anything is written.
  assert.equal(ownershipQueries[0].userId, ctx.actorUserMongoId);
  assert.equal(ownershipQueries[0].organizationId, ctx.organizationMongoId);
});
