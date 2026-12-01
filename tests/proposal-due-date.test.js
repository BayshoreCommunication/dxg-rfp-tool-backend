const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Proposal = require("../modal/proposalsModel").default;
const {
  proposalDueDateProblem, eventStartForDueDate, formatLongDate,
} = require("../src/modules/proposals/domain/proposalSchedule");
const { validateProposalDueDateAnswer } = require("../src/modules/conversations/answerFieldWriter");
const {
  createUpdateOwnedProposal, ProposalScheduleInvalidError,
} = require("../src/modules/proposals/application/authorOwnedProposal");

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const NOW = new Date("2026-12-01T12:00:00Z");

test("the due date rule: on or before the event start, not before yesterday (UTC)", () => {
  assert.equal(formatLongDate("2027-03-05"), "March 5, 2027");
  assert.equal(proposalDueDateProblem("2027-03-01", "2027-03-05", NOW), null);
  assert.equal(proposalDueDateProblem("2027-03-05", "2027-03-05", NOW), null, "the start day itself is allowed");
  assert.equal(
    proposalDueDateProblem("2027-03-06", "2027-03-05", NOW),
    "The proposal due date must be on or before the event start date (March 5, 2027).",
  );
  assert.equal(proposalDueDateProblem("2026-11-30", null, NOW), null, "one day of time-zone tolerance");
  assert.equal(proposalDueDateProblem("2026-11-29", null, NOW), "The proposal due date can't be in the past.");
  assert.equal(proposalDueDateProblem("2026-11-29", "2027-03-05", NOW), "The proposal due date can't be in the past.");
  // No start date: only the past rule applies.
  assert.equal(proposalDueDateProblem("2030-01-01", null, NOW), null);
  // Non-dates are left to the field normalizer.
  assert.equal(proposalDueDateProblem("next week", "2027-03-05", NOW), null);
  assert.equal(eventStartForDueDate("2027-03-05", "2027-03-04"), "2027-03-04");
  assert.equal(eventStartForDueDate(undefined, "2027-03-04"), "2027-03-04");
  assert.equal(eventStartForDueDate("", "not a date"), null);
});

const stubProposal = (t, stored) => {
  const original = Proposal.findOne;
  t.after(() => { Proposal.findOne = original; });
  const calls = [];
  Proposal.findOne = (filter) => {
    calls.push(filter);
    return { select: () => ({ lean: async () => stored }) };
  };
  return calls;
};
const scope = { organizationMongoId: "org", actorUserMongoId: "user", proposalMongoId: "proposal" };
const rejectsWith = (promise, message) => assert.rejects(promise, (error) => {
  assert.equal(error.code, "INVALID_QUESTION_ANSWER");
  assert.equal(error.status, 422);
  assert.equal(error.message, message);
  return true;
});

test("a guided due-date answer after the event start is refused", async (t) => {
  const calls = stubProposal(t, { event: { startDate: "2027-03-05" } });
  await rejectsWith(
    validateProposalDueDateAnswer(scope, "2027-03-10", NOW),
    "The proposal due date must be on or before the event start date (March 5, 2027).",
  );
  assert.equal(calls[0].organizationId, "org", "the read is tenant-scoped");
  await validateProposalDueDateAnswer(scope, "2027-02-01", NOW);
});

test("a guided due-date answer considers the show start date", async (t) => {
  stubProposal(t, { event: { startDate: "2027-03-05" }, venueSchedule: { showStartDate: "2027-03-03" } });
  await rejectsWith(
    validateProposalDueDateAnswer(scope, "2027-03-04", NOW),
    "The proposal due date must be on or before the event start date (March 3, 2027).",
  );
});

test("a past guided due-date answer is refused; without a start date only that rule applies", async (t) => {
  stubProposal(t, {});
  await rejectsWith(validateProposalDueDateAnswer(scope, "2026-11-01", NOW), "The proposal due date can't be in the past.");
  await validateProposalDueDateAnswer(scope, "2031-01-01", NOW);
});

const updateWith = (stored) => {
  const capture = {};
  const update = createUpdateOwnedProposal({
    proposals: {
      findOwnedScheduleById: async (input) => { capture.lookup = input; return stored; },
      updateOwnedById: async (input) => { capture.update = input; return { _id: input.proposalId, ...input.updates }; },
    },
    settings: { findByUserId: async () => ({}) },
  });
  return { capture, update };
};
const save = (update, updates) => update({ proposalId: "p1", ownerUserId: "u1", updates });

test("the proposal save refuses a changed due date after the event start or in the past", async () => {
  const { capture, update } = updateWith({ eventStartDate: day(30), proposalSubmissionDueDate: day(5) });
  await assert.rejects(save(update, { budget: { proposalSubmissionDueDate: day(40) } }), (error) => {
    assert.ok(error instanceof ProposalScheduleInvalidError);
    assert.equal(error.status, 400);
    assert.equal(error.message, `The proposal due date must be on or before the event start date (${formatLongDate(day(30))}).`);
    return true;
  });
  assert.equal(capture.update, undefined, "nothing is written");
  assert.deepEqual(capture.lookup, { proposalId: "p1", ownerUserId: "u1" });
  await assert.rejects(save(update, { budget: { proposalSubmissionDueDate: day(-3) } }), {
    message: "The proposal due date can't be in the past.",
  });
  // The event section in the payload replaces the stored start date.
  await assert.rejects(save(update, { budget: { proposalSubmissionDueDate: day(10) }, event: { startDate: day(8) } }), ProposalScheduleInvalidError);
  await save(update, { budget: { proposalSubmissionDueDate: day(10) } });
  assert.equal(capture.update.updates.budget.proposalSubmissionDueDate, day(10));
});

test("the proposal save leaves an unchanged or absent due date alone", async () => {
  // A stored due date that has since passed must not block unrelated edits.
  const { capture, update } = updateWith({ eventStartDate: day(-30), proposalSubmissionDueDate: day(-40) });
  await save(update, { budget: { proposalSubmissionDueDate: day(-40) }, event: { eventName: "Edited" } });
  assert.equal(capture.update.updates.event.eventName, "Edited");
  await save(update, { event: { eventName: "Again" } });
  await save(update, { budget: { proposalSubmissionDueDate: "" } });
});

test("the proposal edit route answers a schedule error with 400 and the message", () => {
  const controller = fs.readFileSync(path.join(__dirname, "../controller/proposalsController.ts"), "utf8");
  assert.match(controller, /error instanceof ProposalScheduleInvalidError\) \{\s+res\.status\(error\.status\)\.json\(\{ success: false, code: error\.code, message: error\.message \}\)/);
  const patch = fs.readFileSync(path.join(__dirname, "../controller/conversationsController.ts"), "utf8");
  assert.ok(patch.includes("validateProposalDueDateAnswer"), "guided answers check the due date before writing");
});
