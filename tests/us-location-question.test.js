const test = require("node:test");
const assert = require("node:assert/strict");
const Proposal = require("../modal/proposalsModel").default;
const {
  IMPORTANT_FIELD_QUESTIONS, MAX_OPEN_FIELD_QUESTIONS, ANSWER_TYPES, importantFieldPaths,
  answerTargetPaths, questionAnswerType, questionPrompt, parseQuestionUpdate, questionAnswerText,
  validateUsLocationAnswer, usLocationAnswerText, suggestedAnswerFor,
} = require("../src/modules/conversations/domain");
const { planExtractionQuestions } = require("../src/modules/conversations/questionReconciliation");
const { buildIntakeProgress } = require("../src/modules/conversations/intakeProgress");
const { applyAnswersToProposalFields } = require("../src/modules/conversations/answerFieldWriter");
const { questionFieldAnswers } = require("../controller/conversationsController");

const CITY = "/content/venueSchedule/venueCity";
const STATE = "/content/venueSchedule/venueState";
const LOCATION = [CITY, STATE];

const rejects = (fn, message) => assert.throws(fn, (error) => {
  assert.equal(error.code, "INVALID_QUESTION_ANSWER");
  assert.equal(error.status, 422);
  if (message) assert.match(error.message, message);
  return true;
});

test("the location question follows the venue name and attendance fills the opening set", () => {
  assert.ok(ANSWER_TYPES.includes("us_location"));
  const opening = IMPORTANT_FIELD_QUESTIONS.slice(0, MAX_OPEN_FIELD_QUESTIONS);
  assert.deepEqual(opening.map((field) => field.path), [
    "/content/event/eventName",
    "/content/event/startDate",
    "/content/event/endDate",
    "/content/event/eventFormat",
    "/content/event/eventType/eventType",
    "/content/venueSchedule/venueName",
    CITY,
    "/content/event/attendees",
  ]);
  const location = opening[6];
  assert.equal(location.answerType, "us_location");
  assert.equal(location.prompt, "Where will the event be held? Choose the city and state.");
  assert.equal(location.impact, "cost");
  assert.deepEqual(importantFieldPaths(location), LOCATION);
  // No separate state question anywhere in the list.
  assert.ok(IMPORTANT_FIELD_QUESTIONS.every((field) => field.path !== STATE));
  assert.equal(IMPORTANT_FIELD_QUESTIONS.filter((field) => importantFieldPaths(field).includes(STATE)).length, 1);
});

test("the composite location question targets both fields; legacy single-path rows stay plain text", () => {
  assert.deepEqual(answerTargetPaths(LOCATION), LOCATION);
  assert.deepEqual(questionAnswerType(LOCATION), { answerType: "us_location" });
  assert.equal(questionPrompt(`MISSING_FIELD:${CITY}`, LOCATION), "Where will the event be held? Choose the city and state.");
  // Rows stored before the change keep a free-text control and their old wording.
  assert.deepEqual(questionAnswerType([CITY]), { answerType: "text" });
  assert.deepEqual(questionAnswerType([STATE]), { answerType: "text" });
  assert.deepEqual(answerTargetPaths([CITY]), [CITY]);
  assert.deepEqual(answerTargetPaths([STATE]), [STATE]);
  assert.match(questionPrompt(`MISSING_FIELD:${CITY}`, [CITY]), /Which city will host the event/);
  assert.match(questionPrompt(`MISSING_FIELD:${STATE}`, [STATE]), /Which state or region/);
  assert.equal(suggestedAnswerFor([CITY], "Portland"), "Portland");
});

test("an extraction gap on the city alone becomes the composite question", () => {
  const planned = planExtractionQuestions([{ code: "MISSING_CITY", severity: "question", paths: [CITY] }]);
  assert.deepEqual(planned.map((q) => q.paths), [LOCATION]);
});

test("the location slot is complete only when both city and state are saved", () => {
  const index = IMPORTANT_FIELD_QUESTIONS.findIndex((field) => field.path === CITY);
  assert.equal(buildIntakeProgress({ venueSchedule: { venueCity: "Portland" } }, []).items[index].status, "open");
  assert.equal(buildIntakeProgress({ venueSchedule: { venueCity: "Portland", venueState: "OR" } }, []).items[index].status, "answered");
});

test("PATCH parsing accepts a { city, state } object and requires both parts", () => {
  const parsed = parseQuestionUpdate({ status: "answered", answer: { city: "  Portland ", state: " or " } });
  assert.deepEqual(parsed.answer, { city: "Portland", state: "or" });
  rejects(() => parseQuestionUpdate({ status: "answered", answer: { city: "Portland" } }), /state/i);
  rejects(() => parseQuestionUpdate({ status: "answered", answer: { city: "Portland", state: "" } }), /state/i);
  rejects(() => parseQuestionUpdate({ status: "answered", answer: { state: "OR" } }), /city/i);
  assert.equal(questionAnswerText({ city: "Portland", state: "OR" }), "Portland, OR");
  // date_time answers keep working.
  assert.deepEqual(parseQuestionUpdate({ status: "answered", answer: { date: "2027-01-01", time: "08:00" } }).answer, { date: "2027-01-01", time: "08:00" });
});

test("location answers are validated against the U.S. places data", () => {
  assert.deepEqual(validateUsLocationAnswer({ city: "portland", state: "me" }), { city: "Portland", state: "ME" });
  assert.deepEqual(validateUsLocationAnswer({ city: "saint louis", state: "MO" }), { city: "St. Louis", state: "MO" });
  assert.deepEqual(validateUsLocationAnswer({ city: "Washington", state: "DC" }), { city: "Washington", state: "DC" });
  // A city the data does not know is accepted with any valid state.
  assert.deepEqual(validateUsLocationAnswer({ city: "Brand New  Township", state: "TX" }), { city: "Brand New Township", state: "TX" });
  rejects(() => validateUsLocationAnswer({ city: "Portland", state: "ZZ" }), /50 U\.S\. states/);
  rejects(() => validateUsLocationAnswer({ city: "Portland", state: "OTHER" }), /50 U\.S\. states/);
  rejects(() => validateUsLocationAnswer({ city: "Portland", state: "" }), /state/i);
  rejects(() => validateUsLocationAnswer({ city: "", state: "OR" }), /city/i);
  rejects(() => validateUsLocationAnswer({ city: "x".repeat(151), state: "OR" }), /150/);
  rejects(
    () => validateUsLocationAnswer({ city: "kansas city", state: "NE" }),
    /^Kansas City isn't in Nebraska\. Pick one of: Missouri, Kansas\.$/,
  );
  rejects(() => validateUsLocationAnswer({ city: "Carson City", state: "CA" }), /Pick one of: Nevada, Michigan\./);
});

test("the controller maps answers onto question fields by control type", () => {
  assert.deepEqual(questionFieldAnswers(LOCATION, { city: "st. louis", state: "mo" }), [
    { path: CITY, answer: "St. Louis" },
    { path: STATE, answer: "MO" },
  ]);
  rejects(() => questionFieldAnswers(LOCATION, "Portland, OR"), /city and the state/);
  rejects(() => questionFieldAnswers(LOCATION, { date: "2027-01-01", time: "08:00" }), /city and the state/);
  rejects(() => questionFieldAnswers(LOCATION, { city: "Portland", state: "NV" }), /Portland isn't in Nevada/);
  const loadIn = ["/content/venueSchedule/loadInDate", "/content/venueSchedule/loadInTime"];
  assert.deepEqual(questionFieldAnswers(loadIn, { date: "2027-01-01", time: "08:00" }), [
    { path: loadIn[0], answer: "2027-01-01" },
    { path: loadIn[1], answer: "08:00" },
  ]);
  rejects(() => questionFieldAnswers(loadIn, { city: "Portland", state: "OR" }), /load-in/);
  assert.deepEqual(questionFieldAnswers([CITY], "Portland"), [{ path: CITY, answer: "Portland" }]);
  rejects(() => questionFieldAnswers([CITY], { city: "Portland", state: "OR" }), /one answer/);
});

test("suggested and review answers are City, ST strings", () => {
  assert.equal(usLocationAnswerText("Portland", "OR"), "Portland, OR");
  assert.equal(usLocationAnswerText("saint louis", "mo"), "St. Louis, MO");
  assert.equal(usLocationAnswerText("Portland", "Oregon"), "Portland, OR");
  assert.equal(usLocationAnswerText("Portland", ""), "Portland");
  assert.equal(usLocationAnswerText("Portland", undefined), "Portland");
  assert.equal(usLocationAnswerText("Paris", "OTHER"), "Paris");
  assert.equal(usLocationAnswerText("", "OR"), null);
  assert.equal(usLocationAnswerText(undefined, undefined), null);
});

const captureWrite = async (t, answers, options = {}) => {
  const originals = { findOne: Proposal.findOne, findOneAndUpdate: Proposal.findOneAndUpdate };
  t.after(() => Object.assign(Proposal, originals));
  Proposal.findOne = () => ({ select: () => ({ lean: async () => ({}) }) });
  const captured = {};
  Proposal.findOneAndUpdate = (filter, pipeline) => {
    captured.filter = filter;
    captured.set = pipeline[0].$set;
    return { select: () => ({ lean: async () => ({ version: 3 }) }) };
  };
  const applied = await applyAnswersToProposalFields({
    organizationMongoId: "org", actorUserMongoId: "user", proposalMongoId: "proposal", answers, ...options,
  });
  return { applied, ...captured };
};

test("a location answer writes city, state and the derived time zone together", async (t) => {
  const { applied, set, filter } = await captureWrite(t, [
    { path: CITY, answer: "Pensacola" },
    { path: STATE, answer: "FL" },
  ]);
  assert.equal(filter.organizationId, "org");
  assert.equal(set["venueSchedule.venueCity"], "Pensacola");
  assert.equal(set["venueSchedule.venueState"], "FL");
  // City-level override (Pensacola is Central time), applied when the location changes.
  const tz = set["venueSchedule.timeZone"].$cond;
  assert.equal(tz[1], "America/Chicago");
  assert.equal(tz[2], "$venueSchedule.timeZone");
  assert.ok(JSON.stringify(tz[0]).includes('"$venueSchedule.venueState","FL"'));
  assert.deepEqual(applied.map((field) => field.path), LOCATION);

  const portlandMe = await captureWrite(t, [{ path: CITY, answer: "Portland" }, { path: STATE, answer: "ME" }]);
  assert.equal(portlandMe.set["venueSchedule.timeZone"].$cond[1], "America/New_York");
  const unknownCity = await captureWrite(t, [{ path: CITY, answer: "Brand New Township" }, { path: STATE, answer: "AZ" }]);
  assert.equal(unknownCity.set["venueSchedule.venueCity"], "Brand New Township");
  assert.equal(unknownCity.set["venueSchedule.timeZone"].$cond[1], "America/Phoenix");
});

test("a legacy city-only answer still derives the state for known markets", async (t) => {
  const { set } = await captureWrite(t, [{ path: CITY, answer: "Chicago" }]);
  assert.equal(set["venueSchedule.venueCity"], "Chicago");
  assert.equal(set["venueSchedule.venueState"].$cond[1], "IL");
  assert.equal(set["venueSchedule.timeZone"].$cond[1], "America/Chicago");
});

test("the conversation read builds us_location suggestions from both fields", () => {
  const fs = require("node:fs");
  const repository = fs.readFileSync(require("node:path").join(__dirname, "../src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  assert.ok(repository.includes('questionAnswerType(paths).answerType === "us_location"'));
  assert.ok(repository.includes("usLocationAnswerText(value(paths[0]), value(paths[1]))"));
});
