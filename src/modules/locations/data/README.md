# U.S. places data

`usPlaces.json` lists U.S. places (incorporated cities, towns and villages, plus
census-designated places) for the 50 states and DC. The guided intake uses it to
suggest cities and to narrow the state choice for the venue location question
(`src/modules/locations/usPlaces.ts`, `GET /api/v1/locations/us-cities`).

- Source: U.S. Census Bureau, 2024 Gazetteer Files, "Places" national file
  (public domain): https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html
- Shape: `{ source, fields: ["name", "state", "incorporated"], places: [[name, stateCode, 0|1], ...] }`,
  sorted incorporated first, then by land area (largest first). Census
  descriptors ("city", "town", "CDP", "(balance)") are stripped, and
  consolidated city-counties also get their city name ("Nashville-Davidson"
  adds "Nashville").

## Regenerate

```bash
# download and unzip 2024_Gaz_place_national.zip from the page above, then:
python3 scripts/data/build_us_places.py 2024_Gaz_place_national.txt src/modules/locations/data/usPlaces.json
```

`npm run build` copies this folder into `dist/src/modules/locations/data`, where
the compiled module reads it at runtime.
