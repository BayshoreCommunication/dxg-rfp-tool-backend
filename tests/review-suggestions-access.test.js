const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// "Review AI suggestions" (proposal context runs and candidate review/application)
// follows the RFP access policy, like the editor and the workflow (DECISIONS
// 2026-12-07). The controllers authorize; the repositories find the proposal by
// organization, never by its owner.
const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("every context and candidate handler authorizes through the RFP access policy before reading or writing", () => {
  const cases = [
    ["controller/proposalContextController.ts", {
      createSourceProposalContextJob: "edit",
      createProposalContextJob: "edit",
      getProposalContextRun: "view",
      getLatestProposalContextRun: "view",
    }],
    ["controller/candidateApplicationController.ts", {
      saveCandidateReview: "edit",
      readCandidateReview: "view",
      createCandidateApplication: "edit",
      readCandidateApplication: "view",
    }],
  ];
  for (const [file, handlers] of cases) {
    const source = read(file);
    assert.match(source, /checkRequestProposalAccess/, file);
    assert.match(source, /PROPOSAL_ACCESS_DENIED/, file);
    for (const [name, action] of Object.entries(handlers)) {
      const start = source.indexOf(`export const ${name}`);
      assert.ok(start >= 0, `${file}: ${name}`);
      const next = source.indexOf("export const ", start + 1);
      const body = source.slice(start, next < 0 ? undefined : next);
      const authorizeAt = body.search(new RegExp(`await authorize\\([^)]*"${action}"\\)`));
      assert.ok(authorizeAt >= 0, `${file}: ${name} must authorize "${action}"`);
      const firstStore = body.search(/Repository\.|latestProposalContextRunId\(|mongoProposalCandidateMutation\.|appliedCandidateOperationIds\(/);
      assert.ok(firstStore < 0 || authorizeAt < firstStore, `${file}: ${name} reads or writes before authorizing`);
    }
  }
});

test("no review-suggestions query finds the proposal through its owner", () => {
  for (const file of [
    "src/modules/proposalContext/postgresProposalContextRepository.ts",
    "src/modules/proposalContext/latestProposalContext.ts",
    "src/modules/candidateApplication/postgresCandidateApplicationRepository.ts",
    "src/modules/candidateApplication/appliedCandidateOperations.ts",
  ]) {
    assert.doesNotMatch(read(file), /owner_user_id/, file);
  }
  const mutation = read("src/modules/candidateApplication/mongoProposalCandidateMutation.ts");
  assert.doesNotMatch(mutation, /userId:input\.actorUserMongoId/);
  // Still scoped to the organization.
  assert.equal((mutation.match(/organizationId:input\.organizationMongoId/g) || []).length, 2);
});
