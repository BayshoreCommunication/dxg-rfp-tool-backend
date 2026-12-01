// Shared rule for the proposal (vendor response) due date. Used by the guided
// question answer (422 INVALID_QUESTION_ANSWER) and by the regular proposal
// save (400), so both paths say the same thing.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const isIsoDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !ISO_DATE.test(value.trim())) return false;
  const parsed = new Date(`${value.trim()}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value.trim();
};

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "2026-10-15" -> "October 15, 2026". */
export const formatLongDate = (isoDate: string): string => {
  const [year, month, day] = isoDate.split("-").map(Number);
  return `${MONTHS[month - 1]} ${day}, ${year}`;
};

/**
 * The event start used for the rule: the earliest valid date among the event
 * start date and the show start date (either may be missing).
 */
export const eventStartForDueDate = (...candidates: unknown[]): string | null => {
  const dates = candidates.filter(isIsoDate).map((value) => value.trim()).sort();
  return dates[0] ?? null;
};

/**
 * The problem with a proposal due date, or null when it is acceptable. It must
 * be on or before the event start (when one is known) and not before
 * yesterday in UTC (one day of tolerance for time zones). Values that are not
 * YYYY-MM-DD dates are left to the field normalizer.
 */
export const proposalDueDateProblem = (
  dueDate: unknown,
  eventStartDate: string | null,
  now: Date = new Date(),
): string | null => {
  if (!isIsoDate(dueDate)) return null;
  const due = dueDate.trim();
  if (eventStartDate && due > eventStartDate)
    return `The proposal due date must be on or before the event start date (${formatLongDate(eventStartDate)}).`;
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (due < yesterday) return "The proposal due date can't be in the past.";
  return null;
};
