import csv, json, re, sys
src, out = sys.argv[1], sys.argv[2]
STATES = set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split())
SUFFIX = re.compile(r"\s+(?:city and borough|consolidated government|metropolitan government|metro government|unified government|urban county|municipality|borough|village|town|township|city|CDP|comunidad|zona urbana|plantation|corporation)$")  # Census descriptors are lower case; "Carson City" keeps its City
rows = {}
with open(src, newline="", encoding="latin-1") as f:
    r = csv.reader(f, delimiter="\t")
    header = [h.strip() for h in next(r)]
    i = {h: n for n, h in enumerate(header)}
    for row in r:
        st = row[i["USPS"]].strip()
        if st not in STATES: continue
        name = row[i["NAME"]].strip()
        name = re.sub(r"\s+\(balance\)$", "", name, flags=re.I).strip()
        name = SUFFIX.sub("", name, count=1).strip()  # one descriptor only: "Kansas City city"
        name = re.sub(r"\s+\(.*\)$", "", name).strip()
        if not name or len(name) > 80: continue
        inc = 1 if row[i["FUNCSTAT"]].strip() in ("A", "F") else 0
        land = float(row[i["ALAND_SQMI"]] or 0)
        names = [name]
        # Consolidated city-counties carry both names ("Nashville-Davidson",
        # "Louisville/Jefferson County", "Urban Honolulu"); planners type the city.
        if re.search(r"[-/]", name) and (re.search(r"(?i)county|davidson|fayette|clarke|richmond|bibb|muscogee|cusseta|webster|echols", name, re.I) or "balance" in row[i["NAME"]].lower()):
            names.append(re.split(r"[-/]", name)[0].strip())
        if name.startswith("Urban "):
            names.append(name[len("Urban "):])
        for alias in names:
            k = (alias.lower(), st)
            old = rows.get(k)
            if not old or (inc, land) > (old[2], old[3]): rows[k] = [alias, st, inc, land]
places = sorted(rows.values(), key=lambda p: (-p[2], -p[3], p[0], p[1]))
data = {"source": "U.S. Census Bureau, 2024 Gazetteer Files, places (public domain)", "fields": ["name", "state", "incorporated"], "places": [[p[0], p[1], p[2]] for p in places]}
json.dump(data, open(out, "w"), ensure_ascii=False, separators=(",", ":"))
print(len(places))
