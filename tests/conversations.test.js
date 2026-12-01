const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const {
  parseMessageInput,
  parseQuestionUpdate,
  questionAnswerText,
  questionPrompt,
  runStatusMessage,
  conversationsEnabled,
  ConversationError,
  ALL_IMPORTANT_FIELD_QUESTIONS,
  IMPORTANT_FIELD_QUESTIONS,
  MAX_ADAPTIVE_VENUE_QUESTIONS,
  MAX_OPEN_FIELD_QUESTIONS,
  isSelectedVenueName,
  venueNeedsOperationalFollowUp,
  isCatchAllIssue,
  fieldQuestionCode,
  questionImpact,
  questionAnswerType,
  importantFieldPaths,
  ANSWER_TYPES,
  answerTargetPath,
  answerTargetPaths,
  isLoadInAfterShow,
  asksForRoomScheduleHelp,
  parseAssistantActions,
} = require("../src/modules/conversations/domain");
const { approvedCandidatePaths, normalizeCandidate } = require("../src/modules/candidateApplication/canonicalMapping");
const { resolveVenueLocation } = require("../src/modules/conversations/venueLocationResolver");
const { selectConversationAutoApplyAnswers } = require("../src/modules/conversations/conversationAutoApply");

const root = path.join(__dirname, "..");

test("conversations are gated by environment authorization and flag", () => {
  const saved = { n: process.env.NODE_ENV, f: process.env.CONVERSATIONS_ENABLED, a: process.env.AI_ENVIRONMENT };
  delete process.env.AI_ENVIRONMENT;
  process.env.NODE_ENV = "production";
  process.env.CONVERSATIONS_ENABLED = "true";
  assert.equal(conversationsEnabled(), false);
  process.env.NODE_ENV = "test";
  assert.equal(conversationsEnabled(), true);
  process.env.CONVERSATIONS_ENABLED = "false";
  assert.equal(conversationsEnabled(), false);
  for (const [key, env] of [["NODE_ENV", saved.n], ["CONVERSATIONS_ENABLED", saved.f], ["AI_ENVIRONMENT", saved.a]])
    env === undefined ? delete process.env[key] : (process.env[key] = env);
});

test("message input validation bounds content, intent, sources and version", () => {
  assert.deepEqual(parseMessageInput({ content: " hello ", intent: "chat" }), { content: "hello", intent: "chat", sourceIds: [], expectedProposalVersion: null });
  assert.throws(() => parseMessageInput({ content: "", intent: "chat" }), ConversationError);
  assert.throws(() => parseMessageInput({ content: "x".repeat(8001), intent: "chat" }), ConversationError);
  assert.throws(() => parseMessageInput({ content: "x", intent: "delete_everything" }), ConversationError);
  assert.throws(() => parseMessageInput({ content: "x", intent: "extract_requirements", sourceIds: [] }), ConversationError);
  assert.throws(() => parseMessageInput({ content: "x", intent: "extract_requirements", sourceIds: ["not-a-uuid"] }), ConversationError);
  assert.throws(() => parseMessageInput({ content: "x", intent: "generate_draft" }), ConversationError);
  const uuid = "01890b2e-58b1-7c7e-9b0a-1a2b3c4d5e6f";
  const parsed = parseMessageInput({ content: "extract these", intent: "extract_requirements", sourceIds: [uuid, uuid] });
  assert.deepEqual(parsed.sourceIds, [uuid]);
  assert.equal(parseMessageInput({ content: "", intent: "generate_draft", expectedProposalVersion: 3 }).expectedProposalVersion, 3);
});

test("a Northstar-style chat brief selects every safe explicit field for empty-only application", () => {
  const candidates = [
    { path: "/content/event/eventName", value: "Northstar Leadership Summit 2026", confidence: 0.99 },
    { path: "/content/event/startDate", value: "2026-09-14", confidence: 0.97 },
    { path: "/content/event/endDate", value: "2026-09-16", confidence: 0.97 },
    { path: "/content/event/eventFormat", value: "Hybrid", confidence: 0.97 },
    { path: "/content/event/eventType/eventType", value: "Corporate Conference", confidence: 0.94 },
    { path: "/content/event/attendees", value: "450", confidence: 0.99 },
    { path: "/content/hybridVirtual/virtualAttendeeEstimate", value: "300", confidence: 0.98 },
    { path: "/content/venueSchedule/venueName", value: "Lakeside Grand Chicago", confidence: 0.98 },
    { path: "/content/venueSchedule/venueCity", value: "Chicago", confidence: 0.98 },
    { path: "/content/budget/proposalSubmissionDueDate", value: "2026-08-07", confidence: 0.98 },
    // Weak output remains reviewable instead of being applied unattended.
    { path: "/content/budget/estimatedAvBudget", value: "USD 180,000–240,000", confidence: 0.79 },
    // Invalid model output is also left for review.
    { path: "/content/venueSchedule/loadInDate", value: "September 13", confidence: 0.99 },
    // Two values for one field are an extraction conflict, never a guess.
    { path: "/content/venueSchedule/venueType", value: "Hotel Ballroom", confidence: 0.96 },
    { path: "/content/venueSchedule/venueType", value: "Convention Center", confidence: 0.95 },
  ];
  const answers = selectConversationAutoApplyAnswers(
    candidates,
    new Set(["/content/venueSchedule/venueType"]),
  );
  assert.deepEqual(
    answers.map((answer) => answer.path),
    [
      "/content/event/eventName",
      "/content/event/startDate",
      "/content/event/endDate",
      "/content/event/eventFormat",
      "/content/event/eventType/eventType",
      "/content/event/attendees",
      "/content/hybridVirtual/virtualAttendeeEstimate",
      "/content/venueSchedule/venueName",
      "/content/venueSchedule/venueCity",
      "/content/budget/proposalSubmissionDueDate",
    ],
  );
});

test("room schedule help selects only allowlisted assistant actions", () => {
  assert.equal(asksForRoomScheduleHelp("Can I upload an Excel room schedule?"), true);
  assert.equal(asksForRoomScheduleHelp("Tell me about the event schedule"), false);
  // Naming the feature without a spreadsheet word used to fall through to the
  // generic acknowledgement, which is how planners actually phrase the ask.
  assert.equal(asksForRoomScheduleHelp("Can you help me set up the room schedule?"), true);
  assert.equal(asksForRoomScheduleHelp("How do I fill in the room by room?"), true);
  assert.equal(asksForRoomScheduleHelp("I need to import my schedule template"), true);
  assert.equal(asksForRoomScheduleHelp("What time does the room open?"), false);
  assert.deepEqual(
    parseAssistantActions(["download_room_schedule_template", "delete_proposal", "open_room_specifications"]),
    ["download_room_schedule_template", "open_room_specifications"],
  );
});

test("question updates require an answer only when marking answered", () => {
  assert.deepEqual(parseQuestionUpdate({ status: "dismissed" }), { status: "dismissed", answer: "", useOnlyIfEmpty: false });
  assert.deepEqual(parseQuestionUpdate({ status: "answered", answer: "300 guests" }), { status: "answered", answer: "300 guests", useOnlyIfEmpty: false });
  assert.deepEqual(parseQuestionUpdate({ status: "answered", answer: { date: "2026-09-01", time: "07:30" } }), {
    status: "answered",
    answer: { date: "2026-09-01", time: "07:30" },
    useOnlyIfEmpty: false,
  });
  // The workspace applies extracted defaults with useOnlyIfEmpty, so a later
  // automatic application can never overwrite what the planner typed. Anything
  // other than an explicit true means "write it".
  assert.equal(parseQuestionUpdate({ status: "answered", answer: "300 guests", useOnlyIfEmpty: true }).useOnlyIfEmpty, true);
  for (const value of ["true", 1, null, undefined])
    assert.equal(parseQuestionUpdate({ status: "answered", answer: "300 guests", useOnlyIfEmpty: value }).useOnlyIfEmpty, false, String(value));
  assert.equal(questionAnswerText({ date: "2026-09-01", time: "07:30" }), "2026-09-01 at 07:30");
  assert.throws(() => parseQuestionUpdate({ status: "answered", answer: { date: "2026-09-01" } }), ConversationError);
  assert.throws(() => parseQuestionUpdate({ status: "answered", answer: { time: "07:30" } }), ConversationError);
  assert.throws(() => parseQuestionUpdate({ status: "answered" }), ConversationError);
  assert.throws(() => parseQuestionUpdate({ status: "open" }), ConversationError);
  assert.throws(() => parseQuestionUpdate({ status: "answered", answer: "x".repeat(4001) }), ConversationError);
});

test("question prompts are plain language for known and unknown codes", () => {
  assert.match(questionPrompt("MISSING_ROOM_COUNT", []), /how many event rooms/i);
  const fallback = questionPrompt("MISSING_LOAD_IN_TIME", ["/content/venueSchedule/loadInTime"]);
  assert.match(fallback, /load in time/i);
  assert.doesNotMatch(fallback, /MISSING_|loadInTime|Please review:/);
});

test("combined load-in answers cannot fall after show start", () => {
  assert.equal(isLoadInAfterShow({ loadInDate: "2026-09-01", loadInTime: "07:30", showDate: "2026-09-02", showTime: "09:00" }), false);
  assert.equal(isLoadInAfterShow({ loadInDate: "2026-09-02", loadInTime: "07:30", showDate: "2026-09-02", showTime: "09:00" }), false);
  assert.equal(isLoadInAfterShow({ loadInDate: "2026-09-02", loadInTime: "09:30", showDate: "2026-09-02", showTime: "09:00" }), true);
  assert.equal(isLoadInAfterShow({ loadInDate: "2026-09-03", loadInTime: "07:30", showDate: "2026-09-02" }), true);
});

test("important-field whitelist only contains approved candidate paths with plain prompts", () => {
  assert.ok(IMPORTANT_FIELD_QUESTIONS.length >= 8);
  const seen = new Set();
  for (const field of IMPORTANT_FIELD_QUESTIONS) {
    for (const fieldPath of importantFieldPaths(field)) {
      assert.ok(approvedCandidatePaths.includes(fieldPath), `${fieldPath} must be an approved candidate path`);
      assert.ok(!seen.has(fieldPath), `${fieldPath} listed twice`);
      seen.add(fieldPath);
    }
    assert.ok(field.prompt.length > 0 && field.prompt.length <= 1000, field.path);
    assert.ok(["schedule", "cost", "production", "scope"].includes(field.impact), field.path);
    assert.ok(fieldQuestionCode(field.path).length <= 100, field.path);
  }
  // Cost drivers and schedule anchors are present.
  for (const path of [
    "/content/event/startDate",
    "/content/event/endDate",
    "/content/event/attendees",
    "/content/venueSchedule/numberOfEventRooms",
    "/content/venueSchedule/venueCity",
    "/content/venueSchedule/isUnionVenue",
    "/content/venue/inHouseAvRequired",
    "/content/budget/proposalSubmissionDueDate",
    "/content/venue/riggingRequired",
    "/content/venue/powerDropsRequired",
  ])
    assert.ok(seen.has(path), path);
  assert.equal(
    seen.has("/content/videoRecordingStep/videoRecordingRequired"),
    false,
    "the retired standalone section is not asked proactively",
  );
  assert.ok(
    ALL_IMPORTANT_FIELD_QUESTIONS.some(
      (field) =>
        field.path === "/content/videoRecordingStep/videoRecordingRequired",
    ),
    "the dormant question remains available for restoration",
  );
});

test("the opening question set covers attendance, the biggest cost driver", () => {
  const opening = IMPORTANT_FIELD_QUESTIONS.slice(0, MAX_OPEN_FIELD_QUESTIONS).map((field) => field.path);
  // Attendance used to rank below venue state — which the city answer fills in
  // automatically — and so fell outside the cap and was never asked at all.
  assert.ok(opening.includes("/content/event/attendees"), "attendance must be asked before the first draft");
  assert.ok(opening.includes("/content/event/eventName"));
  assert.ok(opening.includes("/content/event/startDate"));
  assert.ok(opening.includes("/content/event/endDate"));
  assert.ok(opening.includes("/content/venueSchedule/venueCity"));
});

test("guided intake asks event type using the editor's supported choices", () => {
  const question = IMPORTANT_FIELD_QUESTIONS.find((item) => item.path === "/content/event/eventType/eventType");
  assert.ok(question);
  assert.equal(question.answerType, "choice");
  assert.ok(question.options.includes("Corporate Conference"));
  assert.ok(question.options.includes("Hybrid Broadcast / Studio Production"));
  assert.ok(question.options.includes("Other"));
  assert.ok(IMPORTANT_FIELD_QUESTIONS.indexOf(question) < MAX_OPEN_FIELD_QUESTIONS);
});

test("catch-all detection targets broad missing-field issues, not small conflicts", () => {
  const manyPaths = Array.from({ length: 12 }, (_, i) => `/content/event/field${i}`);
  assert.equal(isCatchAllIssue("SOME_ISSUE", manyPaths), true, "more than 8 paths explodes");
  assert.equal(isCatchAllIssue("MISSING_SUPPORTED_FIELDS", ["/content/event/startDate"]), true);
  assert.equal(isCatchAllIssue("MISSING_FIELDS", []), true);
  assert.equal(isCatchAllIssue("missing-fields", []), true);
  assert.equal(isCatchAllIssue("CROSS_SOURCE_CONFLICT", ["/content/event/startDate"]), false);
  assert.equal(isCatchAllIssue("MISSING_ROOM_COUNT", ["/content/venueSchedule/numberOfEventRooms"]), false);
  assert.equal(MAX_OPEN_FIELD_QUESTIONS, 8);
  assert.ok(IMPORTANT_FIELD_QUESTIONS.slice(0, MAX_OPEN_FIELD_QUESTIONS).some((field) => field.path === "/content/venueSchedule/venueName"));
  const venueQuestion = IMPORTANT_FIELD_QUESTIONS.find((field) => field.path === "/content/venueSchedule/venueName");
  assert.match(venueQuestion.prompt, /use Skip/i);
  assert.doesNotMatch(venueQuestion.prompt, /Not selected/i);
  // City and state are asked together, never as a separate state question.
  assert.equal(IMPORTANT_FIELD_QUESTIONS.findIndex((field) => field.path === "/content/venueSchedule/venueState"), -1);
  const location = IMPORTANT_FIELD_QUESTIONS.find((field) => field.path === "/content/venueSchedule/venueCity");
  assert.deepEqual(importantFieldPaths(location), ["/content/venueSchedule/venueCity", "/content/venueSchedule/venueState"]);
  const venueType = IMPORTANT_FIELD_QUESTIONS.find((field) => field.path === "/content/venueSchedule/venueType");
  assert.equal(venueType.answerType, "choice");
  assert.ok(venueType.options.includes("Convention Center"));
});

test("city answers derive state and time zone without guessing ambiguous names", () => {
  assert.deepEqual(resolveVenueLocation("Chicago"), {
    city: "Chicago",
    state: "IL",
    timeZone: "America/Chicago",
  });
  assert.deepEqual(resolveVenueLocation("Portland, Oregon"), {
    city: "Portland",
    state: "OR",
    timeZone: "America/Los_Angeles",
  });
  assert.deepEqual(resolveVenueLocation("Washington, DC"), {
    city: "Washington",
    state: "DC",
    timeZone: "America/New_York",
  });
  assert.deepEqual(resolveVenueLocation("Pensacola, Florida"), {
    city: "Pensacola",
    state: "FL",
    timeZone: "America/Chicago",
  });
  assert.deepEqual(resolveVenueLocation("Coeur d'Alene, Idaho"), {
    city: "Coeur D'Alene",
    state: "ID",
    timeZone: "America/Los_Angeles",
  });
  assert.equal(resolveVenueLocation("Portland"), null);
  assert.equal(resolveVenueLocation("Springfield"), null);
  assert.deepEqual(resolveVenueLocation("Paris, France"), {
    city: "Paris",
    state: "OTHER",
    timeZone: "Europe/Paris",
  });
  assert.equal(resolveVenueLocation("Chicago, ZZ"), null);
});

test("venue follow-up questions activate only for a selected venue", () => {
  assert.equal(MAX_ADAPTIVE_VENUE_QUESTIONS, 18);
  assert.equal(isSelectedVenueName("Hyatt Regency Chicago"), true);
  for (const deferred of ["", "Not selected", "TBD", "undecided", "unknown", "N/A"])
    assert.equal(isSelectedVenueName(deferred), false, deferred);
  assert.equal(venueNeedsOperationalFollowUp("Hyatt Regency Chicago", undefined), true);
  assert.equal(venueNeedsOperationalFollowUp("Hyatt Regency Chicago", "CONTRACT_SIGNED"), true);
  assert.equal(venueNeedsOperationalFollowUp("Hyatt Regency Chicago", "NOT_SELECTED"), false);
  const adaptivePaths = IMPORTANT_FIELD_QUESTIONS
    .slice(MAX_OPEN_FIELD_QUESTIONS, MAX_ADAPTIVE_VENUE_QUESTIONS)
    .flatMap(importantFieldPaths);
  for (const path of [
    "/content/venueSchedule/venueConfirmedStatus",
    "/content/venueSchedule/isUnionVenue",
    "/content/venue/inHouseAvRequired",
    "/content/venue/riggingRequired",
    "/content/venue/powerDropsRequired",
    "/content/venueSchedule/loadInDate",
    "/content/venueSchedule/loadInTime",
    "/content/venue/venueAccessRequirements",
  ]) assert.ok(adaptivePaths.includes(path), path);
});

test("answer targeting and impact tags only apply to single whitelisted-field questions", () => {
  assert.equal(answerTargetPath(["/content/venueSchedule/numberOfEventRooms"]), "/content/venueSchedule/numberOfEventRooms");
  assert.equal(answerTargetPath(["/content/event/startDate", "/content/event/endDate"]), null);
  assert.deepEqual(answerTargetPaths([
    "/content/venueSchedule/loadInDate",
    "/content/venueSchedule/loadInTime",
  ]), [
    "/content/venueSchedule/loadInDate",
    "/content/venueSchedule/loadInTime",
  ]);
  assert.deepEqual(answerTargetPaths(["/content/event/startDate", "/content/event/endDate"]), []);
  // Any applicable path is writable, not just the 14 the assistant asks
  // proactively. eventTheme is on the candidate whitelist but not in that list,
  // and used to return null — so a CROSS_SOURCE_CONFLICT naming it could be
  // answered and nothing was ever written. The write guard is normalizeCandidate,
  // not membership of the proactive question set.
  assert.ok(approvedCandidatePaths.includes("/content/event/eventTheme"));
  assert.equal(answerTargetPath(["/content/event/eventTheme"]), "/content/event/eventTheme");
  // Genuinely unmappable paths still stay chat-only.
  assert.equal(answerTargetPath(["/content/event/notARealField"]), null);
  assert.equal(answerTargetPath(["/content/roomByRoom/0/audio"]), null, "array paths are not applicable");
  // The event title is asked first, so it targets its field like any other.
  assert.equal(answerTargetPath(["/content/event/eventName"]), "/content/event/eventName");
  assert.equal(answerTargetPath([]), null);
  assert.equal(questionImpact(["/content/venueSchedule/isUnionVenue"]), "cost");
  assert.equal(questionImpact(["/content/event/startDate"]), "schedule");
  assert.equal(questionImpact(["/content/event/eventTheme"]), null);
  assert.equal(questionImpact(["/content/event/eventName"]), "scope");
});

test("every whitelisted question declares an answer control, and only choices carry options", () => {
  for (const field of IMPORTANT_FIELD_QUESTIONS) {
    assert.ok(ANSWER_TYPES.includes(field.answerType), `${field.path} needs a supported answerType`);
    if (field.answerType === "choice") {
      assert.ok(Array.isArray(field.options) && field.options.length >= 2, `${field.path} choice needs options`);
      assert.ok(field.options.every((option) => typeof option === "string" && option.trim()), field.path);
    } else {
      assert.equal(field.options, undefined, `${field.path} must not carry options`);
    }
  }
  // The mapping the dashboard depends on.
  const byPath = Object.fromEntries(IMPORTANT_FIELD_QUESTIONS.flatMap((field) =>
    importantFieldPaths(field).map((fieldPath) => [fieldPath, field.answerType])));
  assert.equal(byPath["/content/event/startDate"], "date");
  assert.equal(byPath["/content/event/endDate"], "date");
  assert.equal(byPath["/content/budget/proposalSubmissionDueDate"], "date");
  assert.equal(byPath["/content/event/eventFormat"], "choice");
  assert.equal(byPath["/content/event/attendees"], "number");
  assert.equal(byPath["/content/venueSchedule/isUnionVenue"], "choice");
  assert.equal(byPath["/content/venue/inHouseAvRequired"], "choice");
  assert.equal(byPath["/content/videoRecordingStep/videoRecordingRequired"], undefined);
  assert.equal(byPath["/content/venue/riggingRequired"], "choice");
  assert.equal(byPath["/content/venue/powerDropsRequired"], "choice");
  assert.equal(byPath["/content/hybridVirtual/streamingPlatform"], "choice");
  assert.equal(byPath["/content/venueSchedule/numberOfEventRooms"], "number");
  assert.equal(byPath["/content/venueSchedule/venueCity"], "us_location");
  assert.equal(byPath["/content/venueSchedule/venueState"], "us_location");
  assert.equal(byPath["/content/venueSchedule/loadInDate"], "date_time");
  assert.equal(byPath["/content/venueSchedule/loadInTime"], "date_time");
  const loadInQuestions = IMPORTANT_FIELD_QUESTIONS.filter((field) =>
    importantFieldPaths(field).some((fieldPath) => fieldPath.includes("/loadIn")));
  assert.equal(loadInQuestions.length, 1);
  assert.equal(loadInQuestions[0].prompt, "What date and time can production load-in?");
  assert.deepEqual(importantFieldPaths(loadInQuestions[0]), [
    "/content/venueSchedule/loadInDate",
    "/content/venueSchedule/loadInTime",
  ]);
  // The streaming platform pills must be the same list the wizard step offers.
  const streaming = IMPORTANT_FIELD_QUESTIONS.find((f) => f.path === "/content/hybridVirtual/streamingPlatform");
  assert.deepEqual([...streaming.options], [
    "Client-Owned Platform",
    "Attendee Hub (Cvent)",
    "Zoom Webinar",
    "ON24",
    "Hopin",
    "Webex Events",
    "YouTube Live",
    "Vendor Recommendation Needed",
    "Other",
  ]);
});

test("every choice option round-trips through the candidate normalizer for its own path", () => {
  // A pill the UI shows is submitted verbatim, so it must be a value the
  // proposal writer accepts — otherwise the answer bounces with a 422.
  for (const field of IMPORTANT_FIELD_QUESTIONS.filter((f) => f.answerType === "choice"))
    for (const option of field.options) {
      const normalized = normalizeCandidate(field.path, option);
      assert.equal(normalized.sourcePath, field.path);
      assert.ok(normalized.mongoValue !== undefined, `${field.path} / ${option}`);
    }
  assert.equal(normalizeCandidate("/content/event/eventFormat", "In-Person").mongoValue, "In-Person");
  assert.equal(normalizeCandidate("/content/venue/riggingRequired", "Not sure").mongoValue, "NOT_SURE");
  assert.equal(normalizeCandidate("/content/hybridVirtual/streamingPlatform", "Vendor Recommendation Needed").mongoValue, "Vendor Recommendation Needed");
});

test("answer controls are only typed for single whitelisted-field questions", () => {
  assert.deepEqual(questionAnswerType(["/content/event/startDate"]), { answerType: "date" });
  assert.deepEqual(questionAnswerType(["/content/venueSchedule/numberOfEventRooms"]), { answerType: "number" });
  assert.deepEqual(questionAnswerType(["/content/venueSchedule/isUnionVenue"]), { answerType: "choice", options: ["Yes", "No", "Not sure"] });
  assert.equal(questionAnswerType(["/content/hybridVirtual/streamingPlatform"]).options.length, 9);
  assert.deepEqual(questionAnswerType([
    "/content/venueSchedule/loadInDate",
    "/content/venueSchedule/loadInTime",
  ]), { answerType: "date_time" });
  // Non-whitelisted, multi-path and empty questions stay free text.
  assert.deepEqual(questionAnswerType(["/content/event/eventName"]), { answerType: "text" });
  assert.deepEqual(questionAnswerType(["/content/event/startDate", "/content/event/endDate"]), { answerType: "text" });
  assert.deepEqual(questionAnswerType([]), { answerType: "text" });
});

test("the conversation read payload carries the answer control alongside the impact tag", () => {
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  for (const value of ["questionAnswerType", "answerType,", "options: options ? [...options] : []"])
    assert.ok(repository.includes(value), value);
  // The answer message pairing lets the thread show the question above the answer.
  assert.ok(repository.includes("answeredMessageId: q.answered_message_id ?? null"), "read must expose answeredMessageId");
  assert.ok(/SELECT[^;]*answered_message_id[^;]*FROM rfpilot\.clarification_questions/.test(repository), "the column must be selected");
  assert.ok(repository.includes("supersedeRetiredOpenQuestions"));
  assert.ok(repository.includes("isRetiredProposalWorkflowPath"));
  const reconciliation = fs.readFileSync(path.join(root, "src/modules/conversations/questionReconciliation.ts"), "utf8");
  assert.ok(reconciliation.includes("if (!paths.length || paths.some(isRetiredProposalWorkflowPath)) continue"));
});

test("reading an existing conversation does not advance its updated timestamp", () => {
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  assert.ok(repository.includes("ON CONFLICT(proposal_reference_id) DO NOTHING"));
  assert.ok(repository.includes("SELECT * FROM rfpilot.conversations WHERE proposal_reference_id=$1"));
  assert.equal(
    repository.includes("ON CONFLICT(proposal_reference_id) DO UPDATE SET updated_at=now()"),
    false,
    "a read must not look like a conversation mutation",
  );
});

test("the conversation endpoint exposes runtime chat-extraction capability", () => {
  const controller = fs.readFileSync(path.join(root, "controller/conversationsController.ts"), "utf8");
  assert.ok(controller.includes("conversationExtractionEnabled"));
  assert.ok(controller.includes("capabilities: { conversationExtraction:"));
});

test("whitelisted answers normalize through the candidate mapping as human data entry", () => {
  const rooms = normalizeCandidate("/content/venueSchedule/numberOfEventRooms", "6");
  assert.equal(rooms.mongoPath, "venueSchedule.numberOfEventRooms");
  assert.equal(rooms.mongoValue, "6");
  const union = normalizeCandidate("/content/venueSchedule/isUnionVenue", "yes");
  assert.equal(union.mongoValue, "YES");
  const start = normalizeCandidate("/content/event/startDate", "2026-09-01");
  assert.equal(start.mongoValue, "2026-09-01");
  assert.throws(() => normalizeCandidate("/content/event/startDate", "next Tuesday"), /YYYY-MM-DD/);
  assert.throws(() => normalizeCandidate("/content/venueSchedule/numberOfEventRooms", "lots"), /between 1 and 200/);
});

test("catch-all explosion and answer field writing are wired into repository and controller", () => {
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  // The catch-all card is never inserted: explosion happens before the generic insert.
  const reconciliation = fs.readFileSync(path.join(root, "src/modules/conversations/questionReconciliation.ts"), "utf8");
  assert.ok(repository.includes("planExtractionQuestions(issues.rows)"));
  assert.ok(reconciliation.includes("isCatchAllIssue"), "planner must detect catch-all issues");
  assert.ok(reconciliation.includes("MAX_OPEN_FIELD_QUESTIONS"), "planner must cap ordinary field questions");
  assert.equal(repository.match(/await reconcileQuestionDuplicates\(c, proposalRefId, PROPOSAL_CONTEXT_INPUT_VERSION\)/g).length, 2, "read and snapshot must reconcile the same question set");
  const controller = fs.readFileSync(path.join(root, "controller/conversationsController.ts"), "utf8");
  assert.ok(controller.includes("applyAnswersToProposalFields"), "controller must write typed answers into the proposal");
  assert.ok(controller.indexOf("applyAnswersToProposalFields") < controller.indexOf("updateQuestion"), "field writes must precede resolving the question so invalid values re-ask");
  assert.ok(controller.includes("appendRoomScheduleSuggestionWhenReady"), "resolving guided intake must offer the room schedule workflow at the right point");
  const writer = fs.readFileSync(path.join(root, "src/modules/conversations/answerFieldWriter.ts"), "utf8");
  for (const guard of ["normalizeCandidate", "status: \"unsubmitted\"", "isDraft: true", "$ifNull: [\"$version\", 1]", "$cond", "$eq"])
    assert.ok(writer.includes(guard), guard);
  for (const locationBehavior of ["resolveVenueLocation", "venueSchedule.venueState", "venueSchedule.timeZone", "...derivedSet"])
    assert.ok(writer.includes(locationBehavior), locationBehavior);
  for (const recoveryGuard of ["supersededByThisAnswer", "appliedPaths.every((path) => questionPaths.includes(path))"])
    assert.ok(repository.includes(recoveryGuard), recoveryGuard);
  for (const compositeGuard of ["applyAnswersToProposalFields", "questionAnswerText", "appliedFields"])
    assert.ok(controller.includes(compositeGuard), compositeGuard);
  for (const delayedSuggestionGuard of ["/content/venueSchedule/numberOfEventRooms", "room_question_open", "status IN ('answered','dismissed')", "already_suggested", "actions @>", "ROOM_SCHEDULE_GUIDANCE_MESSAGE"])
    assert.ok(repository.includes(delayedSuggestionGuard), delayedSuggestionGuard);
});

test("rich chat extraction uses the document pipeline and only fills empty proposal fields", () => {
  const handler = fs.readFileSync(
    path.join(root, "src/modules/durableJobs/proposalContextHandler.ts"),
    "utf8",
  );
  const autoApply = fs.readFileSync(
    path.join(root, "src/modules/conversations/conversationAutoApply.ts"),
    "utf8",
  );
  const writer = fs.readFileSync(
    path.join(root, "src/modules/conversations/answerFieldWriter.ts"),
    "utf8",
  );
  const repository = fs.readFileSync(
    path.join(root, "src/modules/conversations/postgresConversationRepository.ts"),
    "utf8",
  );

  assert.ok(handler.includes("autoApplyConversationContextRun"));
  assert.ok(autoApply.includes('source.origin === "conversation"'));
  assert.ok(autoApply.includes("AUTO_APPLY_MIN_CONFIDENCE"));
  assert.ok(autoApply.includes("onlyIfEmpty: true"));
  assert.ok(writer.includes("input.onlyIfEmpty"));
  assert.ok(writer.includes("untitled proposal"));
  assert.ok(repository.includes("conversation-auto-apply:${ctx.runId}"));
});

test("retired and old-epoch questions cannot leak through history, direct answers, or counts", () => {
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  const fieldGaps = fs.readFileSync(path.join(root, "src/modules/conversations/fieldGapQuestions.ts"), "utf8");
  const writer = fs.readFileSync(path.join(root, "src/modules/conversations/answerFieldWriter.ts"), "utf8");
  for (const token of [
    "PROPOSAL_CONTEXT_INPUT_VERSION",
    "PROPOSAL_DRAFT_INPUT_VERSION",
    "retiredAnswerMessageIds",
    "staleRunMessages",
    "excludedMessageIds",
    "activeQuestionCount",
    "activeMessageCount",
    "q.context_run_id IS NULL OR cj.id IS NOT NULL",
  ]) assert.ok(repository.includes(token), token);
  assert.match(repository, /readQuestion[\s\S]*?paths\.some\(isRetiredProposalWorkflowPath\)/);
  assert.match(repository, /updateQuestion[\s\S]*?questionPaths\.some\(isRetiredProposalWorkflowPath\)/);
  assert.ok(writer.includes("isRetiredProposalWorkflowPath"));
  assert.ok(fieldGaps.includes("jsonb_array_elements_text"));
  assert.ok(fieldGaps.includes("LEGACY_STANDALONE_VIDEO_RECORDING_ROOT"));
  assert.ok(fieldGaps.includes("CANONICAL_STANDALONE_VIDEO_RECORDING_ROOT"));
});

test("run status narration covers every lifecycle state", () => {
  for (const runType of ["proposal_context", "proposal_draft"])
    for (const status of ["queued", "running", "succeeded", "failed", "conflict"])
      assert.ok(runStatusMessage(runType, status).length > 10, `${runType}:${status}`);
  assert.match(runStatusMessage("proposal_context", "succeeded"), /extracted/i);
  assert.match(runStatusMessage("proposal_draft", "succeeded"), /cited draft/i);
});

test("conversation reads repair a failed draft turn when the same run later succeeds", () => {
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  const materialize = repository.slice(
    repository.indexOf("const materializeRuns"),
    repository.indexOf("const materializeChatJobs"),
  );
  assert.match(materialize, /status='failed' AND run_type='proposal_draft'/,
    "failed draft messages must be rechecked, not treated as permanently terminal");
  assert.match(materialize, /status === "succeeded"[\s\S]*?"complete"/,
    "a recovered run must restore its existing conversation turn to complete");
  assert.match(materialize, /\["queued", "running"\][\s\S]*?"pending"/,
    "a retried run must return its conversation turn to pending while it executes");
});

test("conversation migration enforces tenancy, ordinals and question lifecycle", () => {
  const up = fs.readFileSync(path.join(root, "migrations/postgres/017_conversations.up.sql"), "utf8");
  for (const value of [
    "rfpilot.conversations",
    "rfpilot.conversation_messages",
    "rfpilot.conversation_message_attachments",
    "rfpilot.clarification_questions",
    "UNIQUE(conversation_id,ordinal)",
    "UNIQUE(proposal_reference_id)",
    "UNIQUE(message_id,source_id)",
    "'open','answered','dismissed','superseded'",
    "conversation_messages_idempotency_idx",
  ])
    assert.ok(up.includes(value), value);
  assert.equal((up.match(/FORCE ROW LEVEL SECURITY/g) || []).length, 4);
  assert.equal((up.match(/current_organization_id\(\)/g) || []).length, 8);
});

test("SSE endpoint and message route are wired with authentication", () => {
  const route = fs.readFileSync(path.join(root, "routes/conversationsRoute.ts"), "utf8");
  for (const value of ["conversation/events", "conversation/messages", "authenticate", "authorizeAction(\"proposal:write\")", "conversation-user-write", "userWriteLimit"])
    assert.ok(route.includes(value), value);
  const controller = fs.readFileSync(path.join(root, "controller/conversationsController.ts"), "utf8");
  assert.ok(controller.includes("text/event-stream"));
  assert.ok(controller.indexOf("appendExchange") > controller.indexOf("proposalContextRepository.create"), "run creation must precede message append");
});

test("plain chat replies are accepted into the durable job pipeline", () => {
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  const controller = fs.readFileSync(path.join(root, "controller/conversationsController.ts"), "utf8");
  const worker = fs.readFileSync(path.join(root, "src/modules/durableJobs/worker.ts"), "utf8");
  const handler = fs.readFileSync(path.join(root, "src/modules/durableJobs/conversationChatHandler.ts"), "utf8");
  const jobDomain = fs.readFileSync(path.join(root, "src/modules/durableJobs/domain.ts"), "utf8");

  // The user turn, pending assistant placeholder, job row, and outbox event
  // share one Postgres transaction. The generation/job ID therefore exists
  // before a provider can be called, and Redis remains recoverable transport.
  for (const value of [
    "'conversation_chat','queued'",
    "conversation-chat.v1",
    "INSERT INTO rfpilot.outbox_events",
    "job.queued",
    'status: "pending"',
    "jobId = uuidv7()",
  ])
    assert.ok(repository.includes(value), value);
  assert.ok(repository.indexOf("jobId = uuidv7()") < repository.indexOf("INSERT INTO rfpilot.ai_jobs"));

  // HTTP acceptance is bounded; neither the model nor segment extraction can
  // keep the request open. Duplicate sends retain the same persisted job.
  assert.ok(controller.includes('input.intent === "chat" && exchange.created'));
  assert.ok(controller.includes("durableJobDispatcher.dispatch()"));
  assert.ok(controller.includes("res.status(status)"));
  assert.ok(controller.includes("? 202"));
  assert.ok(controller.includes("void maybeExtractSegment"));
  assert.ok(!controller.includes("appendChatReply"));
  assert.ok(repository.includes("assistantMessageId: assistant.rows[0]?.id"));
  assert.ok(repository.includes("jobId: assistant.rows[0]?.job_id"));

  // The durable worker reloads authoritative state, writes into the existing
  // placeholder, and materializes a visible failure after retry exhaustion.
  assert.ok(jobDomain.includes('"conversation_chat"'));
  for (const value of ["handleConversationChat", '"conversation_chat"', "failChatJob", "UNSUPPORTED_JOB_TYPE"])
    assert.ok(worker.includes(value), value);
  for (const value of ["readChatJob", "buildChatReply", "completeChatJob", "message.jobId"])
    assert.ok(handler.includes(value), value);
  for (const value of ["materializeChatJobs", "dead_letter", "conversation_chat_failed"])
    assert.ok(repository.includes(value), value);
});

test("key questions are generated from empty high-impact fields, with no run required", () => {
  const source = fs.readFileSync(path.join(root, "src/modules/conversations/fieldGapQuestions.ts"), "utf8");
  // A proposal started by conversation alone must still be asked what matters.
  assert.ok(source.includes("context_run_id"), "field-gap questions attach to no run");
  assert.ok(source.includes("NULL,$5,'question'"), "the run reference must be inserted as NULL");
  assert.ok(source.includes("MAX_OPEN_FIELD_QUESTIONS"), "open questions stay capped");
  assert.ok(source.includes("status='superseded'"), "a field that gets filled retires its question");
  assert.ok(source.includes("untitled proposal"), "the creation placeholder counts as empty");
  assert.ok(source.includes("importantFieldPaths"), "composite questions evaluate and persist every canonical path");
  assert.ok(source.includes("WHERE NOT EXISTS"), "field-gap sync must not duplicate an open extraction question");
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  const reconciliation = fs.readFileSync(path.join(root, "src/modules/conversations/questionReconciliation.ts"), "utf8");
  assert.ok(reconciliation.includes("isCompositeAnswerType(field.answerType)"), "specific load-in and location issues must also become one composite question");
  assert.equal((repository.match(/syncFieldGapQuestions\(/g) || []).length, 2, "wired into both read and snapshot");
  const migration = fs.readFileSync(path.join(root, "migrations/postgres/025_field_gap_questions.up.sql"), "utf8");
  assert.ok(migration.includes("ALTER COLUMN context_run_id DROP NOT NULL"));
  assert.ok(migration.includes("WHERE context_run_id IS NULL"), "field-gap questions dedupe on a partial unique index");
});

test("the assistant never claims to be extracting when there are no sources", () => {
  const operations = fs.readFileSync(path.join(root, "src/modules/liveAi/operations.ts"), "utf8");
  assert.ok(operations.includes("When there are NO sources, never claim to be reading, extracting or processing anything"));
  assert.ok(operations.includes("never say that you recorded, captured, saved, added, or applied its details to the proposal"));
  assert.ok(operations.includes("persistenceClaim"));
});

test("deterministic chat fallbacks welcome the planner without false persistence claims", () => {
  const replySource = fs.readFileSync(path.join(root, "src/modules/conversations/chatReply.ts"), "utf8");
  assert.match(replySource, /I’ll help you build this proposal/);
  assert.match(replySource, /Answer the first question below/);
  assert.match(replySource, /uploaded TXT, PDF, or DOC file/);
  assert.match(replySource, /keep existing values unchanged/);
  assert.ok(replySource.includes("isSelfContainedBrief(latestContent)"));
  assert.doesNotMatch(replySource, /I've saved that to this proposal/);
  assert.doesNotMatch(replySource, /I’ve saved that to this proposal/);
});

test("source extraction explicitly preserves discrete high-value facts embedded in prose", () => {
  const { candidateFieldGuidance } = require("../src/modules/liveAi/extractionPipeline");
  const guidance = candidateFieldGuidance();
  for (const field of [
    "/content/event/attendees",
    "/content/hybridVirtual/virtualAttendeeEstimate",
    "/content/venueSchedule/numberOfEventRooms",
    "/content/budget/proposalSubmissionDueDate",
    "/content/budget/estimatedAvBudget",
  ])
    assert.ok(guidance.includes(field), field);
});

test("suggested answers convert extraction candidates into submittable answer strings", () => {
  const { suggestedAnswerFor } = require("../src/modules/conversations/domain");
  // Typed fields pass their canonical form straight through.
  assert.equal(suggestedAnswerFor(["/content/event/startDate"], "2026-10-15"), "2026-10-15");
  assert.equal(suggestedAnswerFor(["/content/event/attendees"], 300), "300");
  assert.equal(suggestedAnswerFor(["/content/event/attendees"], "300"), "300");
  assert.equal(suggestedAnswerFor(["/content/event/eventName"], "  DEMO Town Hall  "), "DEMO Town Hall");
  // Choice questions must suggest one of their own options, mapped from the
  // candidate's canonical/boolean form ("in_person" -> "In-Person").
  assert.equal(suggestedAnswerFor(["/content/event/eventFormat"], "in_person"), "In-Person");
  assert.equal(suggestedAnswerFor(["/content/venueSchedule/isUnionVenue"], true), "Yes");
  assert.equal(suggestedAnswerFor(["/content/venueSchedule/isUnionVenue"], "no"), "No");
  assert.equal(suggestedAnswerFor(["/content/venue/riggingRequired"], "not_sure"), "Not sure");
  assert.equal(
    suggestedAnswerFor(["/content/hybridVirtual/streamingPlatform"], "vendor recommendation needed"),
    "Vendor Recommendation Needed",
  );
});

test("the conversation payload supplies both start and end date suggestions from a split date-range candidate", () => {
  const { suggestedAnswerFor } = require("../src/modules/conversations/domain");
  // Once the range-splitting supplement (operations.ts) has written separate
  // ISO candidates, each question resolves its own suggestion independently —
  // this is the payload-level contract the guided date pickers rely on.
  assert.equal(suggestedAnswerFor(["/content/event/startDate"], "2026-09-14"), "2026-09-14");
  assert.equal(suggestedAnswerFor(["/content/event/endDate"], "2026-09-16"), "2026-09-16");
});

test("suggested answers refuse anything the answer flow could not accept", () => {
  const { suggestedAnswerFor } = require("../src/modules/conversations/domain");
  // A prefill the confirm step would 422 on is worse than none.
  assert.equal(suggestedAnswerFor(["/content/event/startDate"], "October 15, 2026"), null);
  assert.equal(suggestedAnswerFor(["/content/event/attendees"], "around three hundred"), null);
  // A choice value matching none of the offered pills cannot be submitted.
  assert.equal(suggestedAnswerFor(["/content/hybridVirtual/streamingPlatform"], "Twitch Prime Special"), null);
  // Unknown paths, multi-path and empty questions never get suggestions.
  assert.equal(suggestedAnswerFor(["/content/not/a/path"], "x"), null);
  assert.equal(suggestedAnswerFor(["/content/event/startDate", "/content/event/endDate"], "2026-10-15"), null);
  assert.equal(suggestedAnswerFor([], "x"), null);
});

test("every non-null suggestion round-trips through the candidate normalizer", () => {
  const { suggestedAnswerFor } = require("../src/modules/conversations/domain");
  const samples = [
    [["/content/event/startDate"], "2026-10-15"],
    [["/content/event/attendees"], 300],
    [["/content/event/eventFormat"], "hybrid"],
    [["/content/venueSchedule/isUnionVenue"], false],
    [["/content/budget/proposalSubmissionDueDate"], "2026-08-20"],
  ];
  for (const [paths, raw] of samples) {
    const suggestion = suggestedAnswerFor(paths, raw);
    assert.ok(suggestion !== null, `${paths[0]} should produce a suggestion`);
    assert.ok(normalizeCandidate(paths[0], suggestion), `${paths[0]} suggestion must re-normalize`);
  }
});

test("the conversation read payload keeps extracted defaults editable after automatic use", () => {
  const repository = fs.readFileSync(path.join(root, "src/modules/conversations/postgresConversationRepository.ts"), "utf8");
  const controller = fs.readFileSync(path.join(root, "controller/conversationsController.ts"), "utf8");
  // The suggestion is sourced from the newest succeeded run's operations,
  // keyed by path (field-gap questions carry no run id), retained after it is
  // automatically answered, and replaced by the planner's revised value.
  for (const value of [
    "suggestedAnswerFor",
    "latestSucceededContextRun(c, proposalRefId)",
    "suggestedAnswer:",
    "reviewAnswer: answeredValue ?? extractedValue",
    "q.status === \"answered\" && typeof q.answered_content === \"string\"",
    'q.status === "answered"',
    "q.answered_content",
    "revisingAnswer",
    "supersededByThisAnswer",
    "(revisingAnswer || supersededByThisAnswer) && row.answered_message_id",
    'q.issue_code !== "CROSS_SOURCE_CONFLICT"',
  ])
    assert.ok(repository.includes(value), value);
  assert.ok(controller.includes('question.status === "answered"'));
  assert.ok(controller.includes('question.status === "superseded"'));
  assert.ok(repository.includes("q.status='superseded' AND q.answered_message_id IS NOT NULL"));
  assert.ok(repository.includes("THEN 'answered'"));
});

test("a prose count from live extraction still seeds the number question", () => {
  const { suggestedAnswerFor } = require("../src/modules/conversations/domain");
  // The model sometimes emits "approximately 300 attendees" for a count field;
  // the digits are seeded and the planner confirms or edits them.
  assert.equal(suggestedAnswerFor(["/content/event/attendees"], "approximately 300 attendees"), "300");
  assert.equal(suggestedAnswerFor(["/content/venueSchedule/numberOfEventRooms"], "about 12 rooms"), "12");
  // No digits, still no guess — and non-number fields never get the retry.
  assert.equal(suggestedAnswerFor(["/content/event/attendees"], "several hundred"), null);
  assert.equal(suggestedAnswerFor(["/content/event/startDate"], "week 42 of 2026"), null);
});

test("the proposal-details review survives a question being answered", () => {
  // The regression: the dashboard's persistent "Proposal details" card reads
  // question.reviewAnswer ?? question.suggestedAnswer, and the backend sent
  // suggestedAnswer only while status was "open" and never sent reviewAnswer
  // at all. The moment extraction's auto-apply answered the extracted
  // questions every row failed the filter and the whole section vanished —
  // the planner lost the only place they could edit what was extracted.
  const root = path.join(__dirname, "..");
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const repository = read("src/modules/conversations/postgresConversationRepository.ts");

  assert.match(repository, /reviewAnswer: answeredValue \?\? extractedValue/,
    "an answered question keeps a value the review can display and edit");
  assert.match(repository, /answer\.content answered_content/,
    "the answer message is joined so an answered question reports its value");
  assert.match(repository, /q\.status === "open" \|\| q\.status === "answered"/,
    "extraction-backed values stay attached after the question is answered");

  // Editing a detail re-answers a question that is no longer open, which the
  // write path used to reject outright with QUESTION_NOT_OPEN.
  assert.match(repository, /revisingAnswer/, "an answered question can be revised");
  const controller = read("controller/conversationsController.ts");
  assert.match(controller, /question\.status === "answered"/,
    "a revision still writes through to the proposal fields");
  assert.match(controller, /onlyIfEmpty: update\.useOnlyIfEmpty/,
    "automatic application never clobbers an answer the planner edited");
});
