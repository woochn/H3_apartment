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
  "src/js/map.js",
  "src/js/views.js",
]) {
  vm.runInContext(fs.readFileSync(path.join(root, rel), "utf8"), sandbox, { filename: rel });
}

const {
  escHtml,
  getContrastInk,
  hasAptMemo,
  sanitizeMemoEntry,
  loadMemos,
  persistMemos,
  persistDirtyMemos,
  persistSingleMemo,
  buildMemoExportPayload,
  validateMemoImportPayload,
  mergeImportedMemos,
  getHogangnonoUrl,
  hydrateApartmentsWithPrices,
  getDisplayPriceAnalytics,
  getJeonseRatioDisplay,
  makeStopKey,
  getRouteH3ElapsedMin,
  precomputeApartmentRouteCache,
  buildSearchIndex,
  buildMemoSearchIndex,
  updateMemoSearchIndexEntry,
  createInitialState,
  evaluateDataset,
  buildActiveFilterChips,
  computeRelaxationSuggestions,
  parseSearchQuery,
  buildAutocompleteData,
  buildUniqueStops,
  getRoutePathLatLngs,
  sampleRouteArrows,
  buildSparklineSvg,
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

// 8. Missing price complexes NEVER become 5.5억 & Real Avg <= 7억 matches exact verified count!
{
  const nullPriceApts = apartments.filter((a) => a.realPriceAvgEok === null);
  const under7 = runEval((s) => {
    s.filters.priceBasis = "REAL_AVG";
    s.filters.maxPrice = 7.0;
  });
  for (const np of nullPriceApts) {
    assert.strictEqual(under7.filtered.some((a) => a.id === np.id), false, `Null-price ${np.id} must not pass <=7억 filter`);
  }
  const expectedUnder7 = apartments.filter((a) => a.realPriceAvgEok !== null && a.realPriceAvgEok <= 7.0).length;
  assert.strictEqual(under7.filtered.length, expectedUnder7, `Expected <=7억 verified complexes = ${expectedUnder7}, got ${under7.filtered.length}`);
  assert.ok(under7.filtered.every((a) => a.realPriceAvgEok !== null && a.realPriceAvgEok <= 7.0));

  // Synthetic null-price complex must stay null (never 5.5 fallback)
  const synth = hydrateApartmentsWithPrices([staticApts[0]], { updatedAt: "2026-12-30 09:00", apartments: { [staticApts[0].id]: {} } });
  assert.strictEqual(synth.apartments[0].realPriceAvgEok, null);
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

// 14. V2.1: Real roadPath & direction arrow sampling across all 18 routes
{
  for (const r of routes) {
    assert.ok(Array.isArray(r.roadPath) && r.roadPath.length >= r.stops.length, `${r.id} must have valid roadPath`);
    const latlngs = getRoutePathLatLngs(r);
    assert.strictEqual(latlngs.length, r.roadPath.length);
    const arrows = sampleRouteArrows(latlngs, 5);
    assert.ok(arrows.length >= 2, `${r.id} must produce >= 2 direction arrows`);
    for (const a of arrows) {
      assert.ok(Number.isFinite(a.lat) && Number.isFinite(a.lng) && Number.isFinite(a.deg));
    }
  }
}

// 15. Item 1a: Hogangnono URL builder & escaping (disambiguates duplicate names, handles parens & XSS)
{
  const a131 = apartments.find((a) => a.id === "apt131"); // 현대 (수원 영통구 영통동)
  const a144 = apartments.find((a) => a.id === "apt144"); // 현대 (수원 장안구 정자동)
  const u131 = getHogangnonoUrl(a131);
  const u144 = getHogangnonoUrl(a144);
  assert.ok(u131.startsWith("https://hogangnono.com/search?q="));
  assert.ok(u144.startsWith("https://hogangnono.com/search?q="));
  assert.notStrictEqual(u131, u144, "Duplicate apartment names must disambiguate via dong");
  assert.strictEqual(decodeURIComponent(u131.split("?q=")[1]), "영통동 현대");
  assert.strictEqual(decodeURIComponent(u144.split("?q=")[1]), "정자동 현대");

  const uParen = getHogangnonoUrl({ name: "시범한빛 (2차)&특수", dong: "화성시 반송동 (동탄1)" });
  assert.strictEqual(decodeURIComponent(uParen.split("?q=")[1]), "반송동 시범한빛 (2차)&특수");

  const uFallback = getHogangnonoUrl({ name: "테스트단지", dong: "수원/화성 (인접동)" });
  assert.strictEqual(decodeURIComponent(uFallback.split("?q=")[1]), "테스트단지");

  const uXss = getHogangnonoUrl({ name: '<img src=x onerror="alert(1)">', dong: "" });
  assert.ok(!uXss.includes("<") && !uXss.includes(">"), "Hogangnono URL must percent-encode angle brackets");
  assert.strictEqual(getHogangnonoUrl({ name: "   ", dong: "망포동" }), null, "Blank name must return null");
}

// 16. Item 1b: Memo sanitization, storage quota/security error handling, prototype-pollution & JSON backup
{
  assert.strictEqual(sanitizeMemoEntry({ text: "   ", tags: [] }), null, "Whitespace-only memo with no tags must be null");
  const tagOnly = sanitizeMemoEntry({ text: "", tags: ["호재", "없는태그", "호재"] });
  assert.ok(hasAptMemo(tagOnly), "Tag-only memo must count as having a memo");
  assert.deepStrictEqual(Array.from(tagOnly.tags), ["호재"], "Unknown and duplicate tags must be filtered");

  const longTxt = sanitizeMemoEntry({ text: "가".repeat(2500), tags: [] });
  assert.strictEqual(longTxt.text.length, 2000, "Memo text must be capped at 2000 chars");

  // Simulate QuotaExceededError & SecurityError on window.localStorage
  const prevWin = sandbox.window;
  sandbox.window = {
    localStorage: {
      setItem() {
        const e = new Error("quota");
        e.name = "QuotaExceededError";
        throw e;
      },
    },
  };
  const qRes = persistMemos({ apt1: { text: "테스트", tags: ["호재"], updatedAt: new Date().toISOString() } });
  assert.strictEqual(qRes.ok, false);
  assert.strictEqual(qRes.reason, "quota");

  sandbox.window = {
    localStorage: {
      setItem() {
        const e = new Error("blocked");
        e.name = "SecurityError";
        throw e;
      },
    },
  };
  const sRes = persistMemos({ apt1: { text: "테스트", tags: [], updatedAt: new Date().toISOString() } });
  assert.strictEqual(sRes.ok, false);
  assert.strictEqual(sRes.reason, "blocked");
  sandbox.window = prevWin;

  // JSON Export -> Validate -> Merge roundtrip + security checks
  const validIds = new Set(apartments.map((a) => a.id));
  const existing = {
    apt1: { text: "기존 메모", tags: ["임장완료"], updatedAt: "2026-12-20T00:00:00.000Z" },
  };
  const exportPayload = buildMemoExportPayload({
    apt1: { text: "백업 충돌 메모", tags: ["호재"], updatedAt: "2026-12-25T00:00:00.000Z" },
    apt2: { text: "신규 백업 메모", tags: ["로열동"], updatedAt: "2026-12-26T00:00:00.000Z" },
  });
  const checkOk = validateMemoImportPayload(JSON.stringify(exportPayload), validIds, existing);
  assert.strictEqual(checkOk.ok, true);
  assert.strictEqual(checkOk.stats.totalValid, 2);
  assert.strictEqual(checkOk.stats.newCount, 1);
  assert.strictEqual(checkOk.stats.conflictCount, 1);

  const mergedKeep = mergeImportedMemos(existing, checkOk.entries, "keep_existing");
  assert.strictEqual(mergedKeep.apt1.text, "기존 메모", "Default keep_existing must preserve existing conflict");
  assert.strictEqual(mergedKeep.apt2.text, "신규 백업 메모", "New memo must be added on merge");

  const mergedOver = mergeImportedMemos(existing, checkOk.entries, "overwrite_conflicts");
  assert.strictEqual(mergedOver.apt1.text, "백업 충돌 메모", "overwrite_conflicts must replace conflicting entry");

  // Reject prototype pollution, bad version, unknown tags, nested objects
  const protoPayload = '{"version":1,"memos":{"__proto__":{"text":"hack","tags":[]}}}';
  assert.strictEqual(validateMemoImportPayload(protoPayload, validIds, existing).ok, false);
  assert.strictEqual(({}).text, undefined, "Object.prototype must not be polluted");

  const badVer = validateMemoImportPayload(JSON.stringify({ version: 99, memos: {} }), validIds, existing);
  assert.strictEqual(badVer.ok, false);

  const badTag = validateMemoImportPayload(
    JSON.stringify({ version: 1, memos: { apt1: { text: "ok", tags: ["XSS<script>"] } } }),
    validIds,
    existing
  );
  assert.strictEqual(badTag.ok, false);
}

// 17. Item 1b: Memo search (text, tag, choseong, compound), onlyHasMemo filter parity & XSS escape
{
  const memos = Object.create(null);
  memos.apt1 = { text: '남향 로열층 <img src=x onerror=alert(1)>', tags: ["임장완료", "급매주시"], updatedAt: "2026-12-30T00:00:00.000Z" };
  memos.apt2 = { text: "", tags: ["재건축"], updatedAt: "2026-12-30T00:00:00.000Z" };
  const memoIdx = buildMemoSearchIndex(memos);

  // Text keyword search
  const s1 = createInitialState(routes);
  s1.memos = memos;
  s1.query = "남향 로열층";
  const rText = evaluateDataset(apartments, routes, areas, s1, searchIndex, null, memoIdx);
  assert.ok(rText.filtered.some((a) => a.id === "apt1"), "Memo text search must match apt1");

  // Tag + Choseong + Compound search ("망포 임장완료", "ㅈㄱㅊ")
  const s2 = createInitialState(routes);
  s2.memos = memos;
  s2.query = "망포 임장완료";
  const rComp = evaluateDataset(apartments, routes, areas, s2, searchIndex, null, memoIdx);
  assert.ok(rComp.filtered.some((a) => a.id === "apt1"), "Compound area + memo tag search must match apt1");

  const s3 = createInitialState(routes);
  s3.memos = memos;
  s3.query = "ㅈㄱㅊ";
  const rCho = evaluateDataset(apartments, routes, areas, s3, searchIndex, null, memoIdx);
  assert.ok(rCho.filtered.some((a) => a.id === "apt2"), "Choseong tag search 'ㅈㄱㅊ' must match tag-only apt2");

  // Autocomplete marks matchedMemo without leaking memo body
  const acMemo = buildAutocompleteData("임장완료", {
    apartments, routes, areas, landmarks, searchIndex, memoIndex: memoIdx,
    visibleIdSet: rComp.visibleIdSet, commuteById: rComp.commuteById, recentSearches: [],
  });
  const acHit = acMemo.apartments.find((x) => x.apt.id === "apt1");
  assert.ok(acHit && acHit.matchedMemo === true, "Autocomplete must flag matchedMemo on memo-hit complex");

  // onlyHasMemo filter parity (areaCounts == filtered, active chip, relaxation)
  const sOnly = createInitialState(routes);
  sOnly.memos = memos;
  sOnly.filters.onlyHasMemo = true;
  const rOnly = evaluateDataset(apartments, routes, areas, sOnly, searchIndex, null, memoIdx);
  assert.strictEqual(rOnly.filtered.length, 2, "onlyHasMemo must include both text+tag and tag-only memos");
  assert.strictEqual(rOnly.totalAllAreas, rOnly.filtered.length, "onlyHasMemo areaCounts must match filtered");
  const chips = buildActiveFilterChips(sOnly, routes, rOnly.parsedQuery);
  assert.ok(chips.some((c) => c.key === "onlyHasMemo"), "onlyHasMemo must emit active filter chip");

  // Relaxation when onlyHasMemo produces 0 matches
  const sZero = createInitialState(routes);
  sZero.memos = Object.create(null);
  sZero.filters.onlyHasMemo = true;
  const relax = computeRelaxationSuggestions(apartments, routes, areas, sZero, searchIndex, buildMemoSearchIndex(sZero.memos));
  assert.ok(relax.some((x) => x.key === "onlyHasMemo"), "Zero-result onlyHasMemo must suggest relaxing memo filter");

  // O(1) index delete
  updateMemoSearchIndexEntry(memoIdx, "apt2", null);
  assert.strictEqual(memoIdx.has("apt2"), false);

  // XSS escaping safety
  const escaped = escHtml(memos.apt1.text);
  assert.ok(!escaped.includes("<img") && escaped.includes("&lt;img"), "escHtml must neutralize HTML tags");
}

// 18. Item 2: 1-year priceAnalytics + MOLIT jeonse hydration, mixed-area guardrails & 12-month sparkline SVG
{
  // (a) Legacy snapshot without priceAnalytics/priceMeta must never fabricate 1Y new-high or NaN
  const legacyHydrated = hydrateApartmentsWithPrices(staticApts.slice(0, 3), {
    updatedAt: "2026-12-27 09:00",
    apartments: {
      apt1: {
        realPriceAvgEok: 4.63,
        realPriceLatestEok: 5.0,
        recentDeals: [
          { date: "2026.10.30", priceEok: 5.0, priceText: "5억", areaM2: 59.9, floor: "4" },
          { date: "2026.09.03", priceEok: 3.9, priceText: "3.9억", areaM2: 59.9, floor: "8" },
        ],
      },
    },
  });
  const legacyApt1 = legacyHydrated.apartments.find((a) => a.id === "apt1");
  assert.strictEqual(legacyApt1.priceAnalytics, null);
  assert.strictEqual(getDisplayPriceAnalytics(legacyApt1), null);
  assert.strictEqual(getJeonseRatioDisplay(legacyApt1).ratioPct, null);

  // (b) Enriched snapshot: comparable new high vs mixed-area suppressed vs jeonse source labeling
  const mockPayload = {
    updatedAt: "2026-12-30 09:00",
    apartments: {
      apt1: {
        ...pricesPayload.apartments.apt1,
        priceAnalytics: {
          windowMonths: 12,
          dealCount1y: 12,
          avg1yEok: 4.85,
          min1yEok: 4.1,
          min1yDate: "2026.02.10",
          peak1yEok: 5.4,
          peak1yDate: "2026.12.15",
          peak1yFloor: "14",
          vsPeakPct: 0.0,
          isNewHigh1y: true,
          latestDeltaEok: 0.25,
          latestDeltaPct: 4.9,
          priorDealDate: "2026.11.02",
          analyticsComparable: true,
          analyticsAreaM2: 59,
          monthlyTrend: [
            { ym: "2026.02", avgEok: 4.2, minEok: 4.1, maxEok: 4.3, count: 2 },
            { ym: "2026.03", avgEok: 4.5, minEok: 4.5, maxEok: 4.5, count: 1 },
            { ym: "2026.11", avgEok: 5.15, minEok: 5.15, maxEok: 5.15, count: 1 },
            { ym: "2026.12", avgEok: 5.4, minEok: 5.4, maxEok: 5.4, count: 1 },
          ],
        },
        realJeonseLatestEok: 3.3,
        realJeonseLatestText: "3.3억 (26.12.10 · 8층 · 신규)",
        realJeonseAvgEok: 3.2,
        realJeonseNewAvgEok: 3.3,
        realJeonseCount: 6,
        jeonseRatioPct: 66.0,
        jeonseRatioSource: "molit_rent",
        priceMeta: {
          dealAreaMatched: true,
          analyticsComparable: true,
          analyticsAreaM2: 59,
          analyticsAsOf: "2026-12-30",
          tradeWindowComplete: true,
          usedPreviousReal: false,
        },
      },
      apt27: {
        ...pricesPayload.apartments.apt27,
        priceAnalytics: {
          windowMonths: 12,
          dealCount1y: 8,
          avg1yEok: 7.5,
          peak1yEok: 9.2,
          peak1yDate: "2026.10.01",
          vsPeakPct: 0.0,
          isNewHigh1y: true, // should be suppressed when analyticsComparable=false!
          latestDeltaEok: 1.5,
          analyticsComparable: false,
          monthlyTrend: [{ ym: "2026.10", avgEok: 9.2, count: 1 }],
        },
        jeonseRatioPct: 58.4,
        jeonseRatioSource: "naver_asking",
        priceMeta: {
          dealAreaMatched: true,
          analyticsComparable: false,
          tradeWindowComplete: true,
        },
      },
    },
  };

  const { apartments: mockApts } = hydrateApartmentsWithPrices(staticApts.slice(0, 30), mockPayload);
  const m1 = mockApts.find((a) => a.id === "apt1");
  const m27 = mockApts.find((a) => a.id === "apt27");

  const pa1 = getDisplayPriceAnalytics(m1);
  assert.strictEqual(pa1.showNewHighBadge, true, "Comparable 1Y new high must enable badge");
  assert.strictEqual(pa1.displayVsPeakPct, 0.0);
  assert.strictEqual(pa1.displayLatestDeltaEok, 0.25);

  const pa27 = getDisplayPriceAnalytics(m27);
  assert.strictEqual(pa27.comparable, false, "Mixed-area apartment must have comparable=false");
  assert.strictEqual(pa27.showNewHighBadge, false, "Mixed-area apartment must suppress new-high badge");
  assert.strictEqual(pa27.displayVsPeakPct, null);
  assert.strictEqual(pa27.displayLatestDeltaEok, null);

  const jr1 = getJeonseRatioDisplay(m1);
  assert.strictEqual(jr1.isRealTrade, true);
  assert.strictEqual(jr1.ratioPct, 66.0);
  assert.strictEqual(jr1.sourceLabel, "국토부 전세 실거래 기준");

  const jr27 = getJeonseRatioDisplay(m27);
  assert.strictEqual(jr27.isRealTrade, false);
  assert.strictEqual(jr27.sourceLabel, "네이버 전세 호가 참고");

  // (c) 12-month sparkline SVG: gaps NOT bridged (2 separate polylines), <= 4 x-axis date ticks, no NaN
  const svgHtml = buildSparklineSvg(m1.recentDeals, m1.priceAnalytics.monthlyTrend, "2026-12-30");
  assert.ok(!svgHtml.includes("NaN") && !svgHtml.includes("undefined"), "SVG must contain no NaN/undefined");
  const polylineMatches = svgHtml.match(/<polyline\b/g) || [];
  assert.strictEqual(polylineMatches.length, 2, `Expected 2 separate polylines across empty months gap, got ${polylineMatches.length}`);
  const xTickMatches = svgHtml.match(/y="106"/g) || [];
  assert.ok(xTickMatches.length <= 4 && xTickMatches.length >= 2, `Expected <=4 x-axis ticks for 360px safety, got ${xTickMatches.length}`);

  // Single-point monthlyTrend must render cleanly without crashing
  const singleSvg = buildSparklineSvg([], [{ ym: "2026.10", avgEok: 9.2, count: 1 }], "2026-12-30");
  assert.ok(singleSvg.includes("<circle") && singleSvg.includes("9.2억") && !singleSvg.includes("NaN"));

  // (d) Live prices.json hydration check: zero NaN/undefined across all 158 hydrated complexes
  for (const a of apartments) {
    const pa = getDisplayPriceAnalytics(a);
    const jr = getJeonseRatioDisplay(a);
    if (pa && pa.monthlyTrend && pa.monthlyTrend.length > 0) {
      const liveSvg = buildSparklineSvg(a.recentDeals, pa.monthlyTrend, pa.asOf);
      assert.ok(!liveSvg.includes("NaN") && !liveSvg.includes("undefined"), `${a.id} live sparkline has NaN/undefined`);
    }
    if (jr.ratioPct !== null) {
      assert.ok(Number.isFinite(jr.ratioPct) && jr.ratioPct > 0, `${a.id} jeonseRatioPct invalid`);
    }
  }
}

// 19. Astra P0-1 & P1-3: Multi-tab memo persistence, atomic import failure, unavailable localStorage & strict JSON validation
{
  const diskBacking = new Map();
  const prevWin = sandbox.window;
  sandbox.window = {
    localStorage: {
      getItem(k) { return diskBacking.has(k) ? diskBacking.get(k) : null; },
      setItem(k, v) { diskBacking.set(k, String(v)); },
      removeItem(k) { diskBacking.delete(k); },
    },
  };
  const validIds = new Set(apartments.map((a) => a.id));

  // Tab A saves apt1, then Tab B (with stale empty fallbackMemos) saves apt2 -> BOTH must survive!
  const tabAMemo = sanitizeMemoEntry({ text: "탭A 메모", tags: ["호재"], updatedAt: "2026-12-30T01:00:00.000Z" });
  const tabBMemo = sanitizeMemoEntry({ text: "탭B 메모", tags: ["로열동"], updatedAt: "2026-12-30T01:01:00.000Z" });
  const rA = persistSingleMemo("apt1", tabAMemo, Object.create(null), validIds, false);
  assert.strictEqual(rA.ok, true);
  const rB = persistSingleMemo("apt2", tabBMemo, Object.create(null), validIds, false);
  assert.strictEqual(rB.ok, true);
  assert.ok(rB.memos.apt1 && rB.memos.apt1.text === "탭A 메모", "Tab B save must preserve Tab A's apt1 memo");
  assert.ok(rB.memos.apt2 && rB.memos.apt2.text === "탭B 메모", "Tab B save must persist apt2 memo");

  const reloaded = loadMemos(validIds);
  assert.strictEqual(reloaded.apt1.text, "탭A 메모");
  assert.strictEqual(reloaded.apt2.text, "탭B 메모");

  // Atomic import failure must NOT pollute _memoryStore fallback!
  sandbox.window = {
    localStorage: {
      getItem() { throw new Error("blocked"); },
      setItem() {
        const e = new Error("quota");
        e.name = "QuotaExceededError";
        throw e;
      },
    },
  };
  const failAtomic = persistMemos({ apt3: { text: "실패임포트", tags: [], updatedAt: "2026-12-30T02:00:00.000Z" } }, { atomic: true });
  assert.strictEqual(failAtomic.ok, false);
  assert.strictEqual(failAtomic.reason, "quota");
  const fallbackLoaded = loadMemos(validIds);
  assert.strictEqual(fallbackLoaded.apt3, undefined, "Failed atomic import must not pollute memory store fallback");

  // Unavailable localStorage (null) must return { ok: false, reason: "unavailable" }
  sandbox.window = { localStorage: null };
  const unavail = persistMemos({ apt1: tabAMemo }, { atomic: true });
  assert.strictEqual(unavail.ok, false);
  assert.strictEqual(unavail.reason, "unavailable");
  sandbox.window = prevWin;

  // Strict JSON validation: reject >7 tags (7 valid + 1 invalid) and object version without throwing
  const eightTagsPayload = JSON.stringify({
    version: 1,
    memos: {
      apt1: {
        text: "ok",
        tags: ["호재", "재건축", "학군우수", "주차주의", "로열동", "임장완료", "급매주시", "악성태그"],
      },
    },
  });
  assert.strictEqual(validateMemoImportPayload(eightTagsPayload, validIds, null).ok, false, "8 tags with trailing invalid tag must be rejected");
  const objVerPayload = JSON.stringify({ version: { bad: 1 }, memos: {} });
  const objVerRes = validateMemoImportPayload(objVerPayload, validIds, null);
  assert.strictEqual(objVerRes.ok, false, "Object version must cleanly return ok=false without throwing");
}

// 20. Astra P1-4, P1-5 & P2: Strict boolean isNewHigh1y guard + fallback sparkline <= 4 ticks
{
  const tricky = hydrateApartmentsWithPrices([staticApts[0]], {
    updatedAt: "2026-12-30 19:38",
    apartments: {
      [staticApts[0].id]: {
        name: staticApts[0].name,
        realPriceAvgEok: 5.0,
        priceAnalytics: {
          dealCount1y: 5,
          peak1yEok: 5.2,
          isNewHigh1y: "false", // string "false" must NEVER be coerced to true!
          analyticsComparable: true,
        },
      },
    },
  });
  const a0 = tricky.apartments[0];
  assert.strictEqual(a0.priceAnalytics.isNewHigh1y, false, 'String "false" must not become true');
  assert.strictEqual(getDisplayPriceAnalytics(a0).showNewHighBadge, false);

  // Fallback sparkline with 5 deals must render <= 4 x-axis date ticks (360px safe)
  const fiveDeals = [
    { date: "2026.10.30", priceEok: 5.0, priceText: "5억" },
    { date: "2026.10.19", priceEok: 5.4, priceText: "5.4억" },
    { date: "2026.09.15", priceEok: 4.7, priceText: "4.7억" },
    { date: "2026.09.04", priceEok: 4.13, priceText: "4.13억" },
    { date: "2026.09.03", priceEok: 3.9, priceText: "3.9억" },
  ];
  const fbSvg = buildSparklineSvg(fiveDeals, null, "");
  assert.ok(!fbSvg.includes("NaN") && !fbSvg.includes("undefined"));
  const fbTicks = fbSvg.match(/y="106"/g) || [];
  assert.ok(fbTicks.length <= 4, `Fallback sparkline must cap x-axis ticks at <=4, got ${fbTicks.length}`);
}

// 21. Astra P1-6: V2.1 stopKey 5-decimal exact parity & H3 elapsed minutes on multi-campus routes (R12)
{
  const uniqueStopKeySet = new Set(uniqueStops.map((u) => u.key));
  let checkedNonCampus = 0;
  for (const r of routes) {
    for (const st of r.stops || []) {
      if (st.name.includes("H1") || st.name.includes("H2") || st.name.includes("H3") || st.name.includes("캠퍼스")) {
        continue;
      }
      checkedNonCampus++;
      const k = makeStopKey(st.lat, st.lng);
      assert.ok(uniqueStopKeySet.has(k), `Stop key ${k} (${r.id} ${st.name}) must match uniqueStops key`);
    }
  }
  assert.ok(checkedNonCampus >= 70);

  const r12 = routes.find((r) => r.id === "R12");
  const h3Stop = r12.stops.find((s) => s.name.includes("H3"));
  assert.strictEqual(getRouteH3ElapsedMin(r12), h3Stop.elapsedMin, "R12 H3 elapsed time must match H3 stop, not terminal H2 stop");
}

// 22. Astra #27 P0-2, P0-3 & P1-1: Storage recovery preserves Tab B, localStorage getter SecurityError safe, latest1yDate XSS stripped, R14 contrast
{
  const diskBacking = new Map();
  let failWrites = true;
  const prevWin = sandbox.window;
  sandbox.window = {
    localStorage: {
      getItem(k) { return diskBacking.has(k) ? diskBacking.get(k) : null; },
      setItem(k, v) {
        if (failWrites) {
          const e = new Error("quota");
          e.name = "QuotaExceededError";
          throw e;
        }
        diskBacking.set(k, String(v));
      },
    },
  };
  const validIds = new Set(apartments.map((a) => a.id));
  const mA = sanitizeMemoEntry({ text: "탭A 복구메모", tags: ["호재"], updatedAt: "2026-12-30T03:00:00.000Z" });
  const mB = sanitizeMemoEntry({ text: "탭B 기존메모", tags: ["로열동"], updatedAt: "2026-12-30T03:01:00.000Z" });

  // Tab A fails write (quota), Tab B writes apt2 directly to disk, then Tab A recovers with persistDirtyMemos(["apt1"]) -> BOTH survive!
  const sessionA = { apt1: mA };
  const failA = persistDirtyMemos(["apt1"], sessionA, validIds);
  assert.strictEqual(failA.ok, false);
  diskBacking.set("H3_APT_MEMOS", JSON.stringify({ apt2: mB }));
  failWrites = false;
  const recoverA = persistDirtyMemos(["apt1"], sessionA, validIds);
  assert.strictEqual(recoverA.ok, true);
  assert.strictEqual(recoverA.memos.apt1.text, "탭A 복구메모");
  assert.strictEqual(recoverA.memos.apt2.text, "탭B 기존메모", "Recovery commit must preserve Tab B's apt2 memo");

  // Restricted iframe where window.localStorage getter itself throws SecurityError
  const restrictedWin = {};
  Object.defineProperty(restrictedWin, "localStorage", {
    get() {
      const e = new Error("denied");
      e.name = "SecurityError";
      throw e;
    },
  });
  sandbox.window = restrictedWin;
  const secRes = persistMemos({ apt1: mA }, { atomic: true });
  assert.strictEqual(secRes.ok, false);
  assert.strictEqual(secRes.reason, "blocked");
  sandbox.window = prevWin;

  // Remote XSS injection in latest1yDate / peak1yDate must be stripped by _cleanYmdDate!
  const xssHydrated = hydrateApartmentsWithPrices([staticApts[0]], {
    updatedAt: "2026-12-30 20:06",
    apartments: {
      [staticApts[0].id]: {
        name: staticApts[0].name,
        realPriceAvgEok: 5.0,
        priceAnalytics: {
          dealCount1y: 3,
          peak1yEok: 5.2,
          peak1yDate: "<b data-audit>2026.10.01</b>",
          latest1yEok: 5.1,
          latest1yDate: "<img src=x onerror=alert(1)>",
          analyticsComparable: true,
        },
      },
    },
  });
  assert.strictEqual(xssHydrated.apartments[0].priceAnalytics.latest1yDate, null, "Non-YYYY.MM.DD latest1yDate must be stripped");
  assert.strictEqual(xssHydrated.apartments[0].priceAnalytics.peak1yDate, null, "Non-YYYY.MM.DD peak1yDate must be stripped");

  // High-luminance route badge contrast (R14 #FACC15 -> dark ink)
  assert.strictEqual(getContrastInk("#FACC15"), "#111827");
  assert.strictEqual(getContrastInk("#1D4ED8"), "#FFFFFF");
}

console.log("ALL 22 V2.2 JS ENGINE + MEMO + MULTI-TAB + SECURITY + ANALYTICS + ROUTE GEOMETRY REGRESSION SUITES PASSED!");
