import fs from "node:fs";
import path from "node:path";

/*
 * U.S. places (cities, towns, villages and census-designated places) for the
 * guided venue-location question. The data is the public-domain U.S. Census
 * Bureau 2024 Gazetteer places file, reduced by scripts/data/build_us_places.py
 * to [name, stateCode, incorporated] rows for the 50 states and DC, sorted
 * incorporated first and then by land area (largest first). See
 * src/modules/locations/data/README.md for how to regenerate it.
 *
 * The file is read once, lazily, and kept in memory (about 32k rows).
 */

export const US_STATES: readonly { code: string; name: string }[] = Object.freeze([
  { code: "AL", name: "Alabama" }, { code: "AK", name: "Alaska" }, { code: "AZ", name: "Arizona" },
  { code: "AR", name: "Arkansas" }, { code: "CA", name: "California" }, { code: "CO", name: "Colorado" },
  { code: "CT", name: "Connecticut" }, { code: "DE", name: "Delaware" }, { code: "DC", name: "District of Columbia" },
  { code: "FL", name: "Florida" }, { code: "GA", name: "Georgia" }, { code: "HI", name: "Hawaii" },
  { code: "ID", name: "Idaho" }, { code: "IL", name: "Illinois" }, { code: "IN", name: "Indiana" },
  { code: "IA", name: "Iowa" }, { code: "KS", name: "Kansas" }, { code: "KY", name: "Kentucky" },
  { code: "LA", name: "Louisiana" }, { code: "ME", name: "Maine" }, { code: "MD", name: "Maryland" },
  { code: "MA", name: "Massachusetts" }, { code: "MI", name: "Michigan" }, { code: "MN", name: "Minnesota" },
  { code: "MS", name: "Mississippi" }, { code: "MO", name: "Missouri" }, { code: "MT", name: "Montana" },
  { code: "NE", name: "Nebraska" }, { code: "NV", name: "Nevada" }, { code: "NH", name: "New Hampshire" },
  { code: "NJ", name: "New Jersey" }, { code: "NM", name: "New Mexico" }, { code: "NY", name: "New York" },
  { code: "NC", name: "North Carolina" }, { code: "ND", name: "North Dakota" }, { code: "OH", name: "Ohio" },
  { code: "OK", name: "Oklahoma" }, { code: "OR", name: "Oregon" }, { code: "PA", name: "Pennsylvania" },
  { code: "RI", name: "Rhode Island" }, { code: "SC", name: "South Carolina" }, { code: "SD", name: "South Dakota" },
  { code: "TN", name: "Tennessee" }, { code: "TX", name: "Texas" }, { code: "UT", name: "Utah" },
  { code: "VT", name: "Vermont" }, { code: "VA", name: "Virginia" }, { code: "WA", name: "Washington" },
  { code: "WV", name: "West Virginia" }, { code: "WI", name: "Wisconsin" }, { code: "WY", name: "Wyoming" },
].map((state) => Object.freeze(state)));

const STATE_NAME_BY_CODE: ReadonlyMap<string, string> = new Map(US_STATES.map((state) => [state.code, state.name]));

/** Lower-case state name -> code ("new york" -> "NY"), for parsing free-text answers. */
export const STATE_CODE_BY_NAME: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(US_STATES.map((state) => [state.name.toLowerCase(), state.code])),
);

export const isUsStateCode = (value: unknown): value is string =>
  typeof value === "string" && STATE_NAME_BY_CODE.has(value);

export const usStateName = (code: string): string | null => STATE_NAME_BY_CODE.get(code) ?? null;

const TOKEN_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  st: "saint", ste: "sainte", ft: "fort", mt: "mount",
});

/**
 * Case-, diacritic- and punctuation-insensitive key for a place name, with
 * "St."/"Saint", "Ft."/"Fort" and "Mt."/"Mount" treated as equal.
 */
export const normalizePlaceName = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((token) => TOKEN_ALIASES[token] ?? token)
    .join(" ");

type Place = { name: string; state: string; incorporated: boolean; key: string; index: number };
type PlacesFile = { places: [string, string, number][] };

let cache: { places: Place[]; byKey: Map<string, Place[]> } | null = null;

const load = () => {
  if (cache) return cache;
  const file = JSON.parse(
    fs.readFileSync(path.join(__dirname, "data", "usPlaces.json"), "utf8"),
  ) as PlacesFile;
  const places: Place[] = [];
  const byKey = new Map<string, Place[]>();
  const seen = new Set<string>();
  for (const [name, state, incorporated] of file.places) {
    if (!isUsStateCode(state)) continue;
    const key = normalizePlaceName(name);
    if (!key || seen.has(`${key}|${state}`)) continue;
    seen.add(`${key}|${state}`);
    const place: Place = { name, state, incorporated: incorporated === 1, key, index: places.length };
    places.push(place);
    const group = byKey.get(key);
    if (group) group.push(place);
    else byKey.set(key, [place]);
  }
  cache = { places, byKey };
  return cache;
};

/** Every state that has a place with exactly this (normalized) name, in data order. */
export const statesForCity = (city: string): string[] => {
  const key = normalizePlaceName(city);
  if (!key) return [];
  return (load().byKey.get(key) ?? []).map((place) => place.state);
};

/** The data's spelling of a place in a given state, or null when it is not a known place there. */
export const canonicalPlaceName = (city: string, state: string): string | null => {
  const key = normalizePlaceName(city);
  if (!key) return null;
  return (load().byKey.get(key) ?? []).find((place) => place.state === state)?.name ?? null;
};

export const isKnownPlace = (city: string, state: string): boolean => canonicalPlaceName(city, state) !== null;

export type CitySuggestion = { city: string; state: string; stateName: string };

const SAINT_PREFIX = /^(saint|sainte) /;

/**
 * Prefix suggestions on the normalized name (also matching after a leading
 * "St."/"Saint"): exact matches first, then incorporated places, then the
 * data order (larger places first).
 */
export const suggestCities = (prefix: string, limit = 10): CitySuggestion[] => {
  const key = normalizePlaceName(prefix);
  const max = Math.max(0, Math.min(Math.trunc(limit), 100));
  if (!key || max === 0) return [];
  const matches: { place: Place; exact: boolean }[] = [];
  for (const place of load().places) {
    const stripped = place.key.replace(SAINT_PREFIX, "");
    if (!place.key.startsWith(key) && !(stripped !== place.key && stripped.startsWith(key))) continue;
    matches.push({ place, exact: place.key === key });
  }
  matches.sort((a, b) =>
    Number(b.exact) - Number(a.exact) ||
    Number(b.place.incorporated) - Number(a.place.incorporated) ||
    a.place.index - b.place.index);
  return matches.slice(0, max).map(({ place }) => ({
    city: place.name,
    state: place.state,
    stateName: STATE_NAME_BY_CODE.get(place.state) ?? place.state,
  }));
};
