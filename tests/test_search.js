#!/usr/bin/env node
// V2 Search, Commute, Radius & Price Missing Regression Tests (21 Acceptance Criteria Core)
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");

const landmarks = JSON.parse(fs.readFileSync(path.join(root, "data/landmarks.json"), "utf8"));
const areas = JSON.parse(fs.readFileSync(path.join(root, "data/areas.json"), "utf8"));
const routes = JSON.parse(fs.readFileSync(path.join(root, "data/shuttle_routes.json"), "utf8"));
const staticAptsRaw = JSON.parse(fs.readFileSync(path.join(root, "data/static_apartments.json"), "utf8"));
const pricesPayload = JSON.parse(fs.readFileSync(path.join(root, "prices.json"), "utf8"));

const staticApts = staticAptsRaw.map((a) => ({
  ...a,
  areaMin: a.collector.area_min,
  areaMax: a.collector.area_max,
}));

// Load browser JS modules into clean VM sandbox
const sandbox = {
  console,
  H3_CAMPUS: landmarks.h3Campus,
  H1_CAMPUS: landmarks.h1Campus,
  SUBWAY_STATIONS: landmarks.subwayStations,
  LIVING_AREAS: areas,
  SHUTTLE_ROUTES: routes,
  STATIC_APARTMENTS: staticApts,
  EMBEDDED_PRICES_DATA: pricesPayload,
};
vm.createContext(sandbox);

for (const rel of [
  "src/js/storage.js",
  "src/js/store.js",
  "src/js/commute.js",
  "src/js/finance.js",
  "src/js/search.js",
  "src/js/selectors.js",
]) {
  vm.runInContext(fs.readFileSync(path.join(root, rel), "utf8"), sandbox, { filename: rel });
}

const {
  hydrateApartmentsWithPrices,
  precomputeApartmentRouteCache,
  buildSearchIndex,
  createInitialState,
  evaluateDataset,
  parseSearchQuery,
  buildAutocompleteData,
  buildUniqueStops,
} = sandbox;

const { apartments } = hydrateApartmentsWithPrices(staticApts, pricesPayload);
precomputeApartmentRouteCache(apartments, routes);
const searchIndex = buildSearchIndex(apartments, routes, areas);
const uniqueStops = buildUniqueStops(routes);

function runEval(mutator) {
  const s = createInitialState(routes);
  if (mutator) mutator(s);
  return evaluateDataset(apartments, routes, areas, s, searchIndex);
}

// 1. Unique deduplicated stops (80 non-campus stops -> 74 unique coords)
assert.strictEqual(uniqueStops.length, 74, `Expected 74 unique stops, got ${uniqueStops.length}`);

// 2. Multi-token search: "망포 쌍용" -> 망포쌍용에듀파크 #1
{
  const res = runEval((s) => { s.query = "망포 쌍용"; });
  assert.ok(res.filtered.length >= 1, '"망포 쌍용" should return >=1');
  assert.strictEqual(res.filtered[0].name, "망포쌍용에듀파크");
}

// 3. Choseong search: "ㅁㅍㅆㅇ" -> 망포쌍용에듀파크
{
  const res = runEval((s) => { s.query = "ㅁㅍㅆㅇ"; });
  assert.ok(res.filtered.some((a) => a.name === "망포쌍용에듀파크"), '"ㅁㅍㅆㅇ" should find 망포쌍용에듀파크');
}

// 4. Exact route ID: "R1" does NOT mix R10~R18
{
  const parsed = parseSearchQuery("R1", routes, areas, apartments);
  assert.strictEqual(parsed.routeExactId, "R1");
  const res = runEval((s) => { s.query = "R1"; });
  assert.ok(res.filtered.length > 0);
  const ac = buildAutocompleteData("R1", {
    apartments, routes, areas, landmarks, searchIndex,
    visibleIdSet: res.visibleIdSet, commuteById: res.commuteById, recentSearches: [],
  });
  assert.deepStrictEqual(Array.from(ac.routes, (r) => r.id), ["R1"], "R1 autocomplete must not mix R10~R18");
}

// 5. Living areas: 광교 (25 resident + 3 shuttle-connected adjacent separated!) & 동탄
{
  const acG = buildAutocompleteData("광교", {
    apartments, routes, areas, landmarks, searchIndex,
    visibleIdSet: new Set(apartments.map((a) => a.id)), commuteById: new Map(), recentSearches: [],
  });
  assert.strictEqual(acG.areas[0].id, "GWANGGYO");
  assert.strictEqual(acG.areas[0].count, 25, `Expected 25 광교 resident complexes, got ${acG.areas[0].count}`);
  assert.ok(acG.adjacentAreas.length >= 1, "광교 should propose shuttle-connected adjacent complexes separately");

  const acD = buildAutocompleteData("동탄", {
    apartments, routes, areas, landmarks, searchIndex,
    visibleIdSet: new Set(apartments.map((a) => a.id)), commuteById: new Map(), recentSearches: [],
  });
  assert.strictEqual(acD.areas[0].id, "DONGTAN");
  assert.strictEqual(acD.areas.some((a) => a.id === "SHINYEONGTONG"), false, "동탄 must stay distinct from 신영통/신동탄");
}

// 6. Strict parser anti-misparse: "SK뷰파크 2차", "84", "동탄1", "5억대"
{
  const pSk = parseSearchQuery("SK뷰파크 2차", routes, areas, apartments);
  assert.strictEqual(Object.keys(pSk.conditions).length, 0, "SK뷰파크 2차 must not auto-parse numbers");

  const p84 = parseSearchQuery("84", routes, areas, apartments);
  assert.strictEqual(Object.keys(p84.conditions).length, 0, "Bare '84' must not auto-apply area/price filter");

  const pDt1 = parseSearchQuery("동탄1", routes, areas, apartments);
  assert.strictEqual(Object.keys(pDt1.conditions).length, 0, "동탄1 must not auto-parse '1'");

  const p5 = parseSearchQuery("5억대", routes, areas, apartments);
  assert.strictEqual(p5.conditions.minPrice, 5);
  assert.strictEqual(p5.conditions.maxPrice, 6);
  assert.strictEqual(p5.conditions.maxPriceExclusive, true);

  const res5 = runEval((s) => { s.query = "5억대"; });
  assert.ok(res5.filtered.length > 0);
  assert.ok(res5.filtered.every((a) => a.realPriceAvgEok >= 5 && a.realPriceAvgEok < 6));
}

// 7. Strict radius filter: 300m -> 98, 500m -> 142 (under all schedules)
{
  const r300 = runEval((s) => { s.filters.maxWalkDistance = 300; s.filters.scheduleType = "all"; });
  const r500 = runEval((s) => { s.filters.maxWalkDistance = 500; s.filters.scheduleType = "all"; });
  assert.strictEqual(r300.filtered.length, 98, `Expected 300m -> 98, got ${r300.filtered.length}`);
  assert.strictEqual(r500.filtered.length, 142, `Expected 500m -> 142, got ${r500.filtered.length}`);
}

// 8. Missing price complexes (apt59, apt82) NEVER become 5.5억 -> Real Avg <= 7억 returns 78!
{
  const a59 = apartments.find((a) => a.id === "apt59");
  const a82 = apartments.find((a) => a.id === "apt82");
  assert.strictEqual(a59.realPriceAvgEok, null);
  assert.strictEqual(a82.realPriceAvgEok, null);

  const under7 = runEval((s) => {
    s.filters.priceBasis = "REAL_AVG";
    s.filters.maxPrice = 7.0;
  });
  assert.strictEqual(under7.filtered.some((a) => a.id === "apt59" || a.id === "apt82"), false);
  assert.strictEqual(under7.filtered.length, 78, `Expected <=7억 verified complexes = 78, got ${under7.filtered.length}`);
}

// 9. Schedule-aware routing: apt26 (영통아이파크캐슬 1단지) picks R13 (13min, 07:00) instead of shift-only R9 (16min, 04:55)!
{
  const res = runEval((s) => { s.filters.scheduleType = "regular"; });
  const c26 = res.commuteById.get("apt26");
  assert.strictEqual(c26.best.routeId, "R13", `Expected apt26 best regular route R13, got ${c26.best.routeId}`);
  assert.strictEqual(c26.best.totalMin, 13);
}

// 10. Compound query: "망포 7억 이하 출근 20분" + target arrival 08:30 (strict 30-min window [08:00, 08:30]!)
{
  const res = runEval((s) => {
    s.query = "망포 7억 이하 출근 20분";
    s.filters.maxWalkDistance = 500;
    s.filters.arrivalTarget = "08:30";
  });
  assert.ok(res.filtered.length >= 6, `Expected >=6 matching complexes, got ${res.filtered.length}`);
  assert.ok(res.filtered.every((a) => a.realPriceAvgEok !== null && a.realPriceAvgEok <= 7.0));
  assert.ok(res.filtered.every((a) => res.commuteById.get(a.id).totalCommuteMin <= 20));
  assert.ok(
    res.filtered.every((a) => res.commuteById.get(a.id).best.matchedWindow === true),
    "All 08:30 target results must arrive within [08:00, 08:30] window"
  );
}

// 11. Audit #1: Solo R1 returns ONLY R1 complexes (not 158!) & "R1" + 300m applies BOTH to same stop!
{
  const soloR1 = runEval((s) => {
    s.filters.includedRouteIds = new Set(["R1"]);
  });
  assert.ok(soloR1.filtered.length <= 30, `Solo R1 must NOT return 158; got ${soloR1.filtered.length}`);
  assert.ok(
    soloR1.filtered.every((a) => soloR1.commuteById.get(a.id).walkDist <= 650 || a.routeId === "R1"),
    "Solo R1 must not match distant >650m complexes"
  );

  const r1_300 = runEval((s) => {
    s.query = "R1";
    s.filters.maxWalkDistance = 300;
  });
  assert.ok(r1_300.filtered.length > 0);
  assert.ok(
    r1_300.filtered.every((a) => {
      const c = r1_300.commuteById.get(a.id);
      return c.displayStop && c.displayStop.routeId === "R1" && c.displayStop.dist <= 300;
    }),
    "R1 + 300m must match an R1 stop within 300m"
  );
}

// 12. Audit #3: 40평대 returns exact 2 complexes & areaCounts matches filtered on "84㎡"
{
  const p40 = runEval((s) => { s.filters.sizeGroups = ["40"]; });
  assert.strictEqual(p40.filtered.length, 2, `Expected exact 2 40평대 complexes, got ${p40.filtered.length}`);

  const m84 = runEval((s) => { s.query = "84㎡"; });
  assert.strictEqual(
    m84.totalAllAreas,
    m84.filtered.length,
    `84㎡ totalAllAreas (${m84.totalAllAreas}) must match filtered (${m84.filtered.length})`
  );
}

// 13. Audit #9 & #10: Inverted range "7~5억", invalid "6.5억대", and DESC null-last sort
{
  const inv = parseSearchQuery("7~5억", routes, areas, apartments);
  assert.ok(inv.parseWarning.length > 0, "7~5억 must emit parseWarning");
  const invRes = runEval((s) => { s.query = "7~5억"; });
  assert.strictEqual(invRes.filtered.length, 0, "7~5억 must not silently return all 158");

  const dec = parseSearchQuery("6.5억대", routes, areas, apartments);
  assert.ok(dec.parseWarning.length > 0, "6.5억대 must emit parseWarning and not parse as 5억대");
  assert.strictEqual(dec.conditions.minPrice, undefined);

  // DESC sort must still sink null prices to bottom!
  const descReal = runEval((s) => { s.sortKey = "REAL_AVG_ASC"; s.sortDir = "desc"; });
  assert.ok(descReal.filtered[0].realPriceAvgEok !== null, "DESC sort must not float null prices to top");
  assert.strictEqual(descReal.filtered[descReal.filtered.length - 1].realPriceAvgEok, null);
}

console.log("ALL 13 V2 JS ENGINE + ASTRA AUDIT REGRESSION SUITES PASSED!");
