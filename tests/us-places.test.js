const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  US_STATES, statesForCity, suggestCities, isKnownPlace, canonicalPlaceName, normalizePlaceName, usStateName,
} = require("../src/modules/locations/usPlaces");
const { getUsCities, parseUsCityQuery, usCityLookup } = require("../controller/locationsController");

const root = path.resolve(__dirname, "..");

test("the state list is the 50 states plus DC", () => {
  assert.equal(US_STATES.length, 51);
  assert.equal(new Set(US_STATES.map((s) => s.code)).size, 51);
  assert.equal(usStateName("DC"), "District of Columbia");
  assert.equal(usStateName("OTHER"), null);
});

test("statesForCity finds every state with an exactly named place", () => {
  const portland = statesForCity("Portland");
  assert.ok(portland.length > 5);
  assert.equal(portland[0], "OR");
  assert.ok(portland.includes("ME"));
  assert.deepEqual(statesForCity("  portland "), portland);
  assert.deepEqual(statesForCity("Kansas City"), ["MO", "KS"]);
  assert.ok(statesForCity("Nashville").includes("TN"));
  assert.equal(statesForCity("Carson City")[0], "NV");
  assert.deepEqual(statesForCity("Zzyzx Nowhereville"), []);
  assert.deepEqual(statesForCity(""), []);
});

test("St./Saint, Ft./Fort and Mt./Mount, case, accents and punctuation are equivalent", () => {
  assert.deepEqual(statesForCity("St. Louis"), statesForCity("Saint Louis"));
  assert.deepEqual(statesForCity("st louis"), statesForCity("SAINT LOUIS"));
  assert.ok(statesForCity("Saint Louis").includes("MO"));
  assert.deepEqual(statesForCity("Ft. Worth"), statesForCity("Fort Worth"));
  assert.ok(statesForCity("Ft Worth").includes("TX"));
  assert.deepEqual(statesForCity("Mt. Vernon"), statesForCity("Mount Vernon"));
  assert.equal(normalizePlaceName("Coeur d'Alene"), "coeur dalene");
  assert.equal(normalizePlaceName("Cañon City"), "canon city");
  assert.equal(normalizePlaceName("Winston-Salem"), "winston salem");
});

test("isKnownPlace and canonicalPlaceName use the data's spelling", () => {
  assert.equal(isKnownPlace("portland", "ME"), true);
  assert.equal(isKnownPlace("Portland", "NV"), false);
  assert.equal(canonicalPlaceName("saint louis", "MO"), "St. Louis");
  assert.equal(canonicalPlaceName("Nowhereville", "MO"), null);
});

test("suggestCities ranks exact, then incorporated, then larger places and dedupes", () => {
  const port = suggestCities("port", 10);
  assert.equal(port.length, 10);
  assert.deepEqual(port[0], { city: "Portland", state: "OR", stateName: "Oregon" });
  assert.ok(port.every((s) => normalizePlaceName(s.city).startsWith("port")));
  const keys = port.map((s) => `${s.city}|${s.state}`);
  assert.equal(new Set(keys).size, keys.length);
  const exact = suggestCities("Portland", 20);
  assert.ok(exact.slice(0, 5).every((s) => s.city === "Portland"));
  // Matching after a leading Saint/St.
  assert.ok(suggestCities("louis", 20).some((s) => s.city === "St. Louis" && s.state === "MO"));
  assert.ok(suggestCities("st. lou", 5).some((s) => s.city === "St. Louis"));
  assert.deepEqual(suggestCities("", 5), []);
  assert.equal(suggestCities("a", 3).length, 3);
});

test("us-cities query parsing enforces the limits", () => {
  assert.deepEqual(parseUsCityQuery({ q: "  Port " }), { q: "Port", limit: 10 });
  assert.deepEqual(parseUsCityQuery({ q: "Port", limit: "20" }), { q: "Port", limit: 20 });
  assert.deepEqual(parseUsCityQuery({}), { q: "", limit: 10 });
  for (const limit of ["0", "21", "abc", "2.5"])
    assert.throws(() => parseUsCityQuery({ q: "Port", limit }), { status: 400, code: "INVALID_LOCATION_QUERY" });
  assert.throws(() => parseUsCityQuery({ q: "x".repeat(101) }), { status: 400 });
  assert.doesNotThrow(() => parseUsCityQuery({ q: "x".repeat(100) }));
  assert.deepEqual(usCityLookup("P", 10), { suggestions: [], states: [] });
});

const fakeRes = () => {
  const res = { statusCode: 0, body: null, headers: {} };
  res.status = (code) => { res.statusCode = code; return res; };
  res.type = () => res;
  res.set = (key, value) => { res.headers[key] = value; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test("GET /locations/us-cities returns suggestions and the exact-name states", () => {
  const res = fakeRes();
  getUsCities({ query: { q: "Portland", limit: "3" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.suggestions.length, 3);
  assert.deepEqual(res.body.data.suggestions[0], { city: "Portland", state: "OR", stateName: "Oregon" });
  assert.deepEqual(res.body.data.states, statesForCity("Portland"));
  const none = fakeRes();
  getUsCities({ query: { q: "Zzyzx Nowhereville" } }, none);
  assert.deepEqual(none.body.data, { suggestions: [], states: [] });
  const partial = fakeRes();
  getUsCities({ query: { q: "Portl" } }, partial);
  assert.deepEqual(partial.body.data.states, []);
  assert.ok(partial.body.data.suggestions.length > 0);
  const bad = fakeRes();
  getUsCities({ query: { q: "x".repeat(101) } }, bad);
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, "INVALID_LOCATION_QUERY");
});

test("the route requires authentication and is mounted under /api/v1; the build ships the data", () => {
  const route = fs.readFileSync(path.join(root, "routes/locationsRoute.ts"), "utf8");
  assert.match(route, /router\.get\("\/locations\/us-cities", authenticate,/);
  const server = fs.readFileSync(path.join(root, "server.ts"), "utf8");
  assert.ok(server.includes('app.use("/api/v1", locationsRoutes)'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(pkg.scripts.build.includes("src/modules/locations/data"));
  assert.ok(pkg.scripts.lint.includes("routes/locationsRoute.ts"));
  assert.ok(pkg.scripts.lint.includes("controller/locationsController.ts"));
});
