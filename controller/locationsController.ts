import type { Response } from "express";
import type { AuthRequest } from "../middleware/auth";
import { statesForCity, suggestCities } from "../src/modules/locations/usPlaces";

export const MAX_CITY_QUERY_LENGTH = 100;
export const DEFAULT_CITY_SUGGESTIONS = 10;
export const MAX_CITY_SUGGESTIONS = 20;

export class LocationQueryError extends Error {
  readonly status = 400;
  constructor(readonly code: string, message: string) { super(message); }
}

// Parses the us-cities query string. Exported for tests; the handler wraps it.
export const parseUsCityQuery = (query: Record<string, unknown>): { q: string; limit: number } => {
  const rawQ = Array.isArray(query.q) ? query.q[0] : query.q;
  const q = typeof rawQ === "string" ? rawQ.trim() : "";
  if (q.length > MAX_CITY_QUERY_LENGTH)
    throw new LocationQueryError("INVALID_LOCATION_QUERY", `The search text must be ${MAX_CITY_QUERY_LENGTH} characters or fewer.`);
  const rawLimit = Array.isArray(query.limit) ? query.limit[0] : query.limit;
  let limit = DEFAULT_CITY_SUGGESTIONS;
  if (rawLimit !== undefined && rawLimit !== "") {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CITY_SUGGESTIONS)
      throw new LocationQueryError("INVALID_LOCATION_QUERY", `limit must be a whole number from 1 to ${MAX_CITY_SUGGESTIONS}.`);
    limit = parsed;
  }
  return { q, limit };
};

export const usCityLookup = (q: string, limit: number) =>
  q.length < 2
    ? { suggestions: [], states: [] }
    : { suggestions: suggestCities(q, limit), states: statesForCity(q) };

// GET /api/v1/locations/us-cities?q=&limit= — public reference data (U.S.
// Census places); no tenant data is read, but the route still requires a
// signed-in user like the rest of the guided intake.
export const getUsCities = (req: AuthRequest, res: Response) => {
  try {
    const { q, limit } = parseUsCityQuery(req.query as Record<string, unknown>);
    res.set("Cache-Control", "private, max-age=3600");
    res.status(200).json({ data: usCityLookup(q, limit) });
  } catch (error) {
    if (error instanceof LocationQueryError) {
      res.status(error.status).type("application/problem+json").json({
        type: `https://api.rfpilot.example/problems/${error.code.toLowerCase().replace(/_/g, "-")}`,
        title: error.message,
        status: error.status,
        code: error.code,
      });
      return;
    }
    res.status(500).type("application/problem+json").json({
      type: "https://api.rfpilot.example/problems/internal-error",
      title: "City lookup failed",
      status: 500,
      code: "INTERNAL_ERROR",
    });
  }
};
