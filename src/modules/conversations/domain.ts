import { aiRuntimeAuthorized } from "../../../config/aiEnvironment";
import { activeCandidatePaths, candidateFieldMetadata, normalizeCandidate } from "../candidateApplication/canonicalMapping";
import { isRetiredLegacyProposalWorkflowPath } from "../proposals/domain/workflowSections";
import { canonicalPlaceName, isUsStateCode, STATE_CODE_BY_NAME, statesForCity, usStateName } from "../locations/usPlaces";

export class ConversationError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 422) { super(message); }
}

export const conversationsEnabled = () => aiRuntimeAuthorized() && process.env.CONVERSATIONS_ENABLED === "true";

export const MESSAGE_INTENTS = ["chat", "extract_requirements", "generate_draft"] as const;
export type MessageIntent = (typeof MESSAGE_INTENTS)[number];

export const ASSISTANT_ACTION_IDS = [
  "download_room_schedule_template",
  "open_room_specifications",
] as const;
export type AssistantActionId = (typeof ASSISTANT_ACTION_IDS)[number];
export const ROOM_SCHEDULE_ASSISTANT_ACTIONS: readonly AssistantActionId[] = Object.freeze([
  "download_room_schedule_template",
  "open_room_specifications",
]);
export const ROOM_SCHEDULE_GUIDANCE_MESSAGE =
  "Next, add room specifications. If you have a room schedule, download the sample sheet, add one row per function, and upload it in Room Specifications. Functions with the same Room Name will share AV specifications.";

export const parseAssistantActions = (value: unknown): AssistantActionId[] => {
  if (!Array.isArray(value)) return [];
  return [...new Set(value)]
    .filter((item): item is AssistantActionId =>
      typeof item === "string" && ASSISTANT_ACTION_IDS.includes(item as AssistantActionId))
    .slice(0, 2);
};

export const asksForRoomScheduleHelp = (message: string): boolean => {
  const normalized = message.trim().toLowerCase();
  // Naming the feature is enough on its own: planners ask for help with "the
  // room schedule" far more often than they mention a spreadsheet, and the old
  // room-word AND sheet-word pairing sent those turns to the generic fallback.
  if (/\broom (schedule|schedules|by room|grid|matrix)\b/.test(normalized)) return true;
  if (/\b(schedule|function) (template|sheet|spreadsheet|upload|import)\b/.test(normalized)) return true;
  const roomContext = /\b(room|rooms|function|functions|schedule)\b/.test(normalized);
  const sheetContext = /\b(excel|xlsx|spreadsheet|sheet|template|upload|download|import)\b/.test(normalized);
  return roomContext && sheetContext;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type MessageInput = {
  content: string;
  intent: MessageIntent;
  sourceIds: string[];
  expectedProposalVersion: number | null;
};

export const parseMessageInput = (value: Record<string, unknown>): MessageInput => {
  const content = typeof value.content === "string" ? value.content.trim() : "";
  const intent = String(value.intent || "chat") as MessageIntent;
  if (!MESSAGE_INTENTS.includes(intent))
    throw new ConversationError("INVALID_MESSAGE_INTENT", "Message intent is not supported.", 422);
  if (content.length > 8000)
    throw new ConversationError("INVALID_MESSAGE_CONTENT", "Message content exceeds 8000 characters.", 422);
  if (!content && intent === "chat")
    throw new ConversationError("INVALID_MESSAGE_CONTENT", "Message content is required.", 422);
  const raw = Array.isArray(value.sourceIds) ? value.sourceIds.map(String) : [];
  const sourceIds = [...new Set(raw)];
  if (sourceIds.length > 5 || sourceIds.some((id) => !UUID.test(id)))
    throw new ConversationError("INVALID_MESSAGE_SOURCES", "Select up to five valid sources.", 422);
  if (intent === "extract_requirements" && !sourceIds.length)
    throw new ConversationError("INVALID_MESSAGE_SOURCES", "Requirement extraction needs at least one ready source.", 422);
  const expectedProposalVersion = value.expectedProposalVersion === undefined || value.expectedProposalVersion === null
    ? null
    : Number(value.expectedProposalVersion);
  if (expectedProposalVersion !== null && (!Number.isInteger(expectedProposalVersion) || expectedProposalVersion < 1))
    throw new ConversationError("INVALID_PROPOSAL_VERSION", "Expected proposal version is invalid.", 422);
  if (intent === "generate_draft" && expectedProposalVersion === null)
    throw new ConversationError("INVALID_PROPOSAL_VERSION", "Draft generation requires the expected proposal version.", 422);
  return { content, intent, sourceIds, expectedProposalVersion };
};

export type DateTimeQuestionAnswer = { date: string; time: string };
export type UsLocationQuestionAnswer = { city: string; state: string };
export type QuestionAnswer = string | DateTimeQuestionAnswer | UsLocationQuestionAnswer;

export const isUsLocationQuestionAnswer = (value: QuestionAnswer): value is UsLocationQuestionAnswer =>
  typeof value !== "string" && "city" in value;

export const isDateTimeQuestionAnswer = (value: QuestionAnswer): value is DateTimeQuestionAnswer =>
  typeof value !== "string" && "date" in value;

export const questionAnswerText = (answer: QuestionAnswer): string =>
  isUsLocationQuestionAnswer(answer)
    ? `${answer.city}, ${answer.state}`
    : isDateTimeQuestionAnswer(answer) ? `${answer.date} at ${answer.time}` : answer;

export const MAX_LOCATION_CITY_LENGTH = 150;

/**
 * Validates a us_location answer against the U.S. places data and returns it
 * with the data's spelling of the city. A city that is a known place, but not
 * in the chosen state, is refused with the states that do have it; a city the
 * data does not know is accepted with any of the 50 states or DC.
 */
export const validateUsLocationAnswer = (answer: UsLocationQuestionAnswer): UsLocationQuestionAnswer => {
  const city = answer.city.trim().replace(/\s+/g, " ");
  const state = answer.state.trim().toUpperCase();
  if (!city) throw new ConversationError("INVALID_QUESTION_ANSWER", "Enter the city where the event will be held.", 422);
  if (city.length > MAX_LOCATION_CITY_LENGTH)
    throw new ConversationError("INVALID_QUESTION_ANSWER", `The city name must be ${MAX_LOCATION_CITY_LENGTH} characters or fewer.`, 422);
  if (!state) throw new ConversationError("INVALID_QUESTION_ANSWER", "Choose the state where the event will be held.", 422);
  if (!isUsStateCode(state))
    throw new ConversationError("INVALID_QUESTION_ANSWER", "Choose one of the 50 U.S. states or the District of Columbia.", 422);
  const canonical = canonicalPlaceName(city, state);
  if (canonical) return { city: canonical, state };
  const states = statesForCity(city);
  if (states.length) {
    const knownName = canonicalPlaceName(city, states[0]) ?? city;
    const names = states.map((code) => usStateName(code) ?? code);
    throw new ConversationError(
      "INVALID_QUESTION_ANSWER",
      `${knownName} isn't in ${usStateName(state)}. Pick one of: ${names.join(", ")}.`,
      422,
    );
  }
  return { city, state };
};

export const parseQuestionUpdate = (value: Record<string, unknown>) => {
  const status = String(value.status || "");
  const useOnlyIfEmpty = value.useOnlyIfEmpty === true;
  if (!["answered", "dismissed"].includes(status))
    throw new ConversationError("INVALID_QUESTION_STATUS", "Question status must be answered or dismissed.", 422);
  if (status === "dismissed") return { status: "dismissed" as const, answer: "" as QuestionAnswer, useOnlyIfEmpty: false };
  let answer: QuestionAnswer;
  if (typeof value.answer === "string") {
    answer = value.answer.trim();
  } else if (
    value.answer && typeof value.answer === "object" && !Array.isArray(value.answer) &&
    ("city" in value.answer || "state" in value.answer)
  ) {
    const raw = value.answer as Record<string, unknown>;
    answer = {
      city: typeof raw.city === "string" ? raw.city.trim() : "",
      state: typeof raw.state === "string" ? raw.state.trim() : "",
    };
  } else if (value.answer && typeof value.answer === "object" && !Array.isArray(value.answer)) {
    const raw = value.answer as Record<string, unknown>;
    answer = {
      date: typeof raw.date === "string" ? raw.date.trim() : "",
      time: typeof raw.time === "string" ? raw.time.trim() : "",
    };
  } else {
    answer = "";
  }
  if (questionAnswerText(answer).length > 4000)
    throw new ConversationError("INVALID_QUESTION_ANSWER", "Answer exceeds 4000 characters.", 422);
  if ((typeof answer === "string" && !answer) || (isDateTimeQuestionAnswer(answer) && (!answer.date || !answer.time)))
    throw new ConversationError("INVALID_QUESTION_ANSWER", "An answer is required to mark a question answered.", 422);
  if (isUsLocationQuestionAnswer(answer) && !answer.city)
    throw new ConversationError("INVALID_QUESTION_ANSWER", "Enter the city where the event will be held.", 422);
  if (isUsLocationQuestionAnswer(answer) && !answer.state)
    throw new ConversationError("INVALID_QUESTION_ANSWER", "Choose the state where the event will be held.", 422);
  return { status: "answered" as const, answer, useOnlyIfEmpty };
};

// Ordered whitelist of high-impact fields the assistant proactively asks about
// when extraction reports a broad "missing fields" issue. Each path MUST be an
// approved candidate path from canonicalMapping.approvedCandidatePaths so an
// answer can be written straight into the proposal. Order is priority order.
export type ImportantFieldImpact = "schedule" | "cost" | "production" | "scope";
// The control the dashboard renders for a question. `options` are submitted
// verbatim, so every option string MUST be accepted by
// canonicalMapping.normalizeCandidate for that path (covered by tests).
export type ImportantFieldAnswerType = "date" | "time" | "date_time" | "us_location" | "choice" | "number" | "text";
export const ANSWER_TYPES: readonly ImportantFieldAnswerType[] = Object.freeze(["date", "time", "date_time", "us_location", "choice", "number", "text"]);
// Answer types whose one answer writes several proposal fields together.
export const COMPOSITE_ANSWER_TYPES: readonly ImportantFieldAnswerType[] = Object.freeze(["date_time", "us_location"]);
export const isCompositeAnswerType = (answerType: ImportantFieldAnswerType): boolean =>
  COMPOSITE_ANSWER_TYPES.includes(answerType);
export type ImportantFieldQuestion = {
  path: string;
  additionalPaths?: readonly string[];
  prompt: string;
  impact: ImportantFieldImpact;
  answerType: ImportantFieldAnswerType;
  options?: readonly string[];
};
const YES_NO = Object.freeze(["Yes", "No", "Not sure"]);
// Mirrors streamingPlatformOptions in the dashboard wizard
// (components/proposals/ProposalsProcess.tsx/HybridVirtualStep.tsx) so the
// assistant and the form offer the same list.
const STREAMING_PLATFORMS = Object.freeze([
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
const VENUE_TYPES = Object.freeze([
  "Convention Center",
  "Hotel Ballroom",
  "Resort / Conference Center",
  "Theater / Performing Arts Venue",
  "Arena / Stadium",
  "Corporate Campus / HQ",
  "Outdoor Venue / Tent",
  "Broadcast Studio",
  "Restaurant / Private Event Space",
  "Cruise Ship",
  "Other",
]);
const EVENT_TYPES = Object.freeze([
  "Corporate Conference",
  "User / Customer Summit",
  "Sales Kickoff (SKO)",
  "Annual Meeting",
  "Shareholder Event",
  "Product Launch",
  "Awards Show / Gala",
  "Trade Show / Exhibition",
  "Internal Town Hall",
  "Training / Certification Event",
  "Association / Member Conference",
  "Industry Symposium",
  "Hybrid Broadcast / Studio Production",
  "Other",
]);
// Keep the complete catalog so restoring a retired workflow section is a
// one-line availability change. Only the active subset is used proactively.
export const ALL_IMPORTANT_FIELD_QUESTIONS: readonly ImportantFieldQuestion[] = Object.freeze([
  // Asked first: the proposal is created with a placeholder title, and every
  // downstream surface (breadcrumb, draft, exports) reads better once it is real.
  { path: "/content/event/eventName", prompt: "What is this event called?", impact: "scope", answerType: "text" },
  { path: "/content/event/startDate", prompt: "When does the event start? (YYYY-MM-DD)", impact: "schedule", answerType: "date" },
  { path: "/content/event/endDate", prompt: "When does the event end? (YYYY-MM-DD)", impact: "schedule", answerType: "date" },
  { path: "/content/event/eventFormat", prompt: "Is the event in-person, hybrid, or virtual?", impact: "scope", answerType: "choice", options: Object.freeze(["In-Person", "Hybrid", "Virtual"]) },
  { path: "/content/event/eventType/eventType", prompt: "What type of event are you planning?", impact: "scope", answerType: "choice", options: EVENT_TYPES },
  { path: "/content/venueSchedule/venueName", prompt: "Which venue will host the event? Enter the venue name, or use Skip if it is still undecided.", impact: "cost", answerType: "text" },
  // City and state are one question: the dashboard suggests U.S. cities and
  // narrows the state choice to the states that have that city
  // (GET /api/v1/locations/us-cities). It is satisfied only when both fields
  // are filled, so a city extracted from a brief still gets its state asked.
  {
    path: "/content/venueSchedule/venueCity",
    additionalPaths: Object.freeze(["/content/venueSchedule/venueState"]),
    prompt: "Where will the event be held? Choose the city and state.",
    impact: "cost",
    answerType: "us_location",
  },
  // Attendance drives room sizing, crew and nearly every line a vendor quotes,
  // so it belongs in the opening set and fills its last slot.
  { path: "/content/event/attendees", prompt: "How many in-person attendees are expected?", impact: "cost", answerType: "number" },
  { path: "/content/venueSchedule/venueType", prompt: "What type of venue will host the event?", impact: "cost", answerType: "choice", options: VENUE_TYPES },
  { path: "/content/venueSchedule/numberOfEventRooms", prompt: "How many event rooms are required?", impact: "cost", answerType: "number" },
  // Asked only after a real venue is selected.
  { path: "/content/venueSchedule/venueConfirmedStatus", prompt: "What is the venue status?", impact: "cost", answerType: "choice", options: Object.freeze(["Contract signed", "Verbally confirmed", "Preferred", "Not selected"]) },
  { path: "/content/venueSchedule/isUnionVenue", prompt: "Is the venue a union venue? (yes / no / not sure)", impact: "cost", answerType: "choice", options: YES_NO },
  { path: "/content/venue/inHouseAvRequired", prompt: "Must the venue's in-house AV provider be used? (yes / no / not sure)", impact: "cost", answerType: "choice", options: YES_NO },
  { path: "/content/venue/riggingRequired", prompt: "Will this venue require rigging? (yes / no / not sure)", impact: "cost", answerType: "choice", options: YES_NO },
  { path: "/content/venue/powerDropsRequired", prompt: "Will dedicated power drops be required? (yes / no / not sure)", impact: "cost", answerType: "choice", options: YES_NO },
  {
    path: "/content/venueSchedule/loadInDate",
    additionalPaths: Object.freeze(["/content/venueSchedule/loadInTime"]),
    prompt: "What date and time can production load-in?",
    impact: "schedule",
    answerType: "date_time",
  },
  { path: "/content/venue/venueAccessRequirements", prompt: "Are there loading dock, freight elevator, security, parking, or access restrictions?", impact: "production", answerType: "text" },
  { path: "/content/budget/proposalSubmissionDueDate", prompt: "When is the proposal due? (YYYY-MM-DD)", impact: "schedule", answerType: "date" },
  { path: "/content/hybridVirtual/streamingPlatform", prompt: "Which streaming platform will the event use?", impact: "production", answerType: "choice", options: STREAMING_PLATFORMS },
  { path: "/content/videoRecordingStep/videoRecordingRequired", prompt: "Do you need video recording? (yes / no / not sure)", impact: "production", answerType: "choice", options: YES_NO },
]);

export const IMPORTANT_FIELD_QUESTIONS: readonly ImportantFieldQuestion[] =
  Object.freeze(
    ALL_IMPORTANT_FIELD_QUESTIONS.filter(
      (field) =>
        ![field.path, ...(field.additionalPaths ?? [])].some(
          isRetiredLegacyProposalWorkflowPath,
        ),
    ),
  );

export const importantFieldPaths = (field: ImportantFieldQuestion): string[] =>
  [field.path, ...(field.additionalPaths ?? [])];

export const importantFieldQuestionByPath = (path: string): ImportantFieldQuestion | null =>
  IMPORTANT_FIELD_QUESTIONS.find((field) => importantFieldPaths(field).includes(path)) ?? null;

const importantFieldQuestionByPaths = (paths: string[]): ImportantFieldQuestion | null =>
  IMPORTANT_FIELD_QUESTIONS.find((field) => {
    const expected = importantFieldPaths(field);
    return expected.length === paths.length && expected.every((path, index) => path === paths[index]);
  }) ?? null;

// A catch-all extraction issue (e.g. "missing supported fields" listing dozens
// of canonical paths) is never shown as one giant card: it is exploded into
// individual whitelist questions instead.
export const CATCH_ALL_PATH_THRESHOLD = 8;
export const isCatchAllIssue = (code: string, paths: string[]): boolean =>
  paths.length > CATCH_ALL_PATH_THRESHOLD || /missing[_-]?(supported[_-]?)?fields/i.test(code);

// A beginner can produce a useful first draft after the eight highest-impact
// facts. Remaining fields become prioritized improvements after the draft
// instead of an apparently endless intake interview.
export const MAX_OPEN_FIELD_QUESTIONS = 8;
export const MAX_ADAPTIVE_VENUE_QUESTIONS = 18;
export const ADAPTIVE_VENUE_FIELD_PATHS = Object.freeze(
  IMPORTANT_FIELD_QUESTIONS
    .slice(MAX_OPEN_FIELD_QUESTIONS, MAX_ADAPTIVE_VENUE_QUESTIONS)
    .map((field) => field.path),
);

export const isSelectedVenueName = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && !["not selected", "tbd", "undecided", "unknown", "n/a"].includes(normalized);
};

export const venueNeedsOperationalFollowUp = (name: unknown, confirmationStatus: unknown): boolean =>
  isSelectedVenueName(name) &&
  !(typeof confirmationStatus === "string" && ["not_selected", "not selected"].includes(confirmationStatus.trim().toLowerCase()));

// Deterministic per-field issue code so the (proposal, run, issue_code) unique
// key deduplicates exploded questions. Clamped to the 100-char column limit.
export const fieldQuestionCode = (path: string): string => `MISSING_FIELD:${path}`.slice(0, 100);

// Impact tag surfaced to the UI ("affects cost") for single-field questions.
export const questionImpact = (paths: string[]): ImportantFieldImpact | null =>
  importantFieldQuestionByPaths(paths)?.impact ?? null;

// The answer control the UI should render for a question. Only single
// whitelisted-field questions get a typed control; anything else stays a
// free-text box.
export const questionAnswerType = (paths: string[]): { answerType: ImportantFieldAnswerType; options?: readonly string[] } => {
  const field = importantFieldQuestionByPaths(paths);
  if (!field) {
    const metadata = paths.length === 1 ? candidateFieldMetadata[paths[0]] : null;
    if (metadata?.acceptedValues) return { answerType: "choice", options: metadata.acceptedValues };
    if (metadata?.valueKind === "date" || metadata?.valueKind === "time") return { answerType: metadata.valueKind };
    if (metadata?.valueKind === "count") return { answerType: "number" };
    return { answerType: "text" };
  }
  return field.options ? { answerType: field.answerType, options: field.options } : { answerType: field.answerType };
};

// An answer default for a question, sourced from an extraction candidate for
// the same field and converted into a string the question flow can persist or
// revise as-is. The assistant workspace uses valid, non-conflicting defaults
// automatically; the planner only needs to act when a value should change.
//
// Returns null whenever a faithful, submittable representation cannot be
// produced (unknown path, value the field normalizer rejects, or a choice
// value that matches none of the offered options): a wrong or unconfirmable
// default is worse than none, because applying it would 422.
export const suggestedAnswerFor = (paths: string[], rawValue: unknown): string | null => {
  if (paths.length !== 1) return null;
  const { answerType, options } = questionAnswerType(paths);
  let normalized: ReturnType<typeof normalizeCandidate>;
  try {
    normalized = normalizeCandidate(paths[0], rawValue);
  } catch {
    // Number questions get one lenient retry: live extraction sometimes emits
    // prose like "approximately 300 attendees" for a count field. Seeding the
    // digits is safe — the planner still confirms (or edits) the value.
    const digits = answerType === "number" && typeof rawValue === "string" ? /\d{1,9}/.exec(rawValue)?.[0] : null;
    if (!digits) return null;
    try {
      normalized = normalizeCandidate(paths[0], digits);
    } catch {
      return null;
    }
  }
  const optionKey = (value: unknown): string => String(value).trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  let candidate: string | null;
  if (answerType === "choice") {
    // Choice controls submit an option verbatim, so the suggestion must BE one
    // of the options. Booleans map through their Yes/No/Not sure labels; enums
    // match on a punctuation-insensitive key ("in_person" -> "In-Person").
    const canonical = normalized.canonicalValue;
    const wanted = typeof canonical === "boolean"
      ? (canonical ? "yes" : "no")
      : canonical === null ? "notsure" : optionKey(canonical);
    candidate =
      (options ?? []).find((option) => optionKey(option) === wanted) ??
      (options ?? []).find((option) => optionKey(option) === optionKey(normalized.mongoValue)) ??
      null;
  } else if (answerType === "number") {
    candidate = typeof normalized.mongoValue === "string" ? normalized.mongoValue : String(normalized.canonicalValue);
  } else {
    candidate = typeof normalized.canonicalValue === "string" ? normalized.canonicalValue : null;
  }
  if (!candidate) return null;
  // The suggestion must survive the exact validation a typed answer goes
  // through on PATCH, or confirming it would fail.
  try {
    normalizeCandidate(paths[0], candidate);
  } catch {
    return null;
  }
  return candidate;
};

// The review/suggested answer string for a us_location question: "City, ST"
// when both are known, "City" when only the city is, null otherwise.
export const usLocationAnswerText = (city: unknown, state: unknown): string | null => {
  const cleanCity = typeof city === "string" ? city.trim().replace(/\s+/g, " ") : "";
  if (!cleanCity || cleanCity.length > MAX_LOCATION_CITY_LENGTH) return null;
  const rawState = typeof state === "string" ? state.trim() : "";
  const cleanState = STATE_CODE_BY_NAME[rawState.toLowerCase()] ?? rawState.toUpperCase();
  if (isUsStateCode(cleanState)) return `${canonicalPlaceName(cleanCity, cleanState) ?? cleanCity}, ${cleanState}`;
  return cleanCity;
};

// The canonical path an answer should be written to — only when the question
// targets exactly one applicable field, so free-form answers stay chat-only.
//
// This used to require membership of IMPORTANT_FIELD_QUESTIONS, the 14-question
// list the assistant asks proactively. That list was doing double duty as both
// "questions we ask" and "answers we are willing to write", and only the first
// is correct: a CROSS_SOURCE_CONFLICT question can name any of the ~114
// whitelisted paths, so for roughly a hundred of them the planner answered and
// nothing was written — the conflict stayed unresolved forever. The write guard
// is normalizeCandidate, which rejects an invalid value with a 422 before the
// question resolves; membership of the proactive list is not a safety property.
export const answerTargetPath = (paths: string[]): string | null =>
  paths.length === 1 && activeCandidatePaths.includes(paths[0]) ? paths[0] : null;

// Composite writes are deliberately limited to a typed proactive question.
// Arbitrary multi-path extraction conflicts remain chat-only: one free-form
// answer must never be copied into several unrelated proposal fields.
export const answerTargetPaths = (paths: string[]): string[] => {
  const single = answerTargetPath(paths);
  if (single) return [single];
  const field = importantFieldQuestionByPaths(paths);
  return field && isCompositeAnswerType(field.answerType) && paths.every((path) => activeCandidatePaths.includes(path))
    ? [...paths]
    : [];
};

export const isLoadInAfterShow = (input: {
  loadInDate: string;
  loadInTime: string;
  showDate?: string;
  showTime?: string;
}): boolean => Boolean(
  input.showDate && (
    input.loadInDate > input.showDate ||
    (input.loadInDate === input.showDate && Boolean(input.showTime) && input.loadInTime > input.showTime!)
  ),
);

// Plain-language prompts for machine issue codes shown as clarification cards.
const QUESTION_PROMPTS: Record<string, string> = {
  MISSING_EVENT_OVERVIEW: "What is this event about? A name and a short overview unlock the rest of the draft.",
  MISSING_EVENT_OBJECTIVES: "What are the objectives of this event?",
  MISSING_EVENT_DATES: "When does the event take place?",
  MISSING_ROOM_COUNT: "How many event rooms are required?",
  CROSS_SOURCE_CONFLICT: "Your sources disagree on this detail. Which value is correct?",
  PROMPT_INJECTION_IGNORED: "One source contained embedded instructions, which were ignored. Please verify the extracted values.",
};

export const questionPrompt = (code: string, paths: string[]): string => {
  // Conflict/security notices keep their meaning; machine diagnostics never
  // become instructions the planner is expected to decipher.
  const known = QUESTION_PROMPTS[code];
  if (known) return known.slice(0, 1000);
  const field = importantFieldQuestionByPaths(paths);
  if (field) return field.prompt;
  const extraPrompts: Record<string, string> = {
    // Open rows stored before city and state became one question keep their wording.
    "/content/venueSchedule/venueCity": "Which city will host the event? Add the state for ambiguous city names (for example, Portland, OR).",
    "/content/venueSchedule/venueState": "Which state or region will host the event?",
    "/content/venueSchedule/rehearsalDate": "When is the rehearsal? You can skip this if it is not decided yet.",
    "/content/hybridVirtual/virtualAttendeeEstimate": "How many people are expected to attend online?",
    "/content/hybridVirtual/remoteSpeakers/howManyRemoteSpeakers": "How many speakers will present remotely?",
    "/content/venueSchedule/venueAddress": "What is the venue address? You can skip this if it is not decided yet.",
    "/content/venue/venueAvContactName": "Who is the venue's AV contact? You can skip this if it is not decided yet.",
    "/content/venue/venueAvContactEmail": "What is the venue AV contact's email address? You can skip this if it is not decided yet.",
    "/content/venue/venueAvContactPhone": "What is the venue AV contact's phone number? You can skip this if it is not decided yet.",
    "/content/budget/estimatedAvBudget": "What is your estimated AV budget or budget range? You can skip this if it is not decided yet.",
  };
  if (paths.length === 1 && extraPrompts[paths[0]]) return extraPrompts[paths[0]];
  const labels = paths.slice(0, 4).map(path => (path.split("/").pop() || "event detail")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ").toLowerCase());
  return (labels.length ? `Please confirm the ${labels.join(" and ")}. You can skip this if it is not decided yet.` : "Please confirm this event detail, or skip it for now.").slice(0, 1000);
};

export const runStatusMessage = (runType: "proposal_context" | "proposal_draft", status: string): string => {
  if (runType === "proposal_context") {
    if (status === "succeeded") return "I reviewed your sources and extracted the requirements below.";
    if (status === "failed") return "Requirement extraction failed. You can try again.";
    if (status === "conflict") return "The proposal changed while I was reading it. Please retry the extraction.";
    return "Reading your sources and extracting requirements…";
  }
  if (status === "succeeded") return "Here is a cited draft based on the current proposal information.";
  if (status === "failed") return "Draft generation failed. You can try again.";
  if (status === "conflict") return "The proposal changed while drafting. Please regenerate the draft.";
  return "Writing a cited draft from the current proposal information…";
};
