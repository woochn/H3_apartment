// Korean Search Engine: Normalization, Choseong, Multi-Token AND, Living Areas & Strict Condition Grammar
const KOREAN_CHOSEONG = [
  "ㄱ", "ㄲ", "ㄴ", "ㄷ", "ㄸ", "ㄹ", "ㅁ", "ㅂ", "ㅃ", "ㅅ",
  "ㅆ", "ㅇ", "ㅈ", "ㅉ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ",
];

function normalizeText(value = "") {
  return String(value)
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s·._()\-/,]+/g, "");
}

function getChoseong(text = "") {
  let out = "";
  for (const ch of String(text).normalize("NFC")) {
    const code = ch.charCodeAt(0) - 0xac00;
    if (code >= 0 && code <= 11171) {
      out += KOREAN_CHOSEONG[Math.floor(code / 588)];
    } else if (!/[\s·._()\-/,]/.test(ch)) {
      out += ch.toLowerCase();
    }
  }
  return out;
}

function isPureChoseong(token = "") {
  return /^[ㄱ-ㅎ]+$/.test(token);
}

function getAptSizeBuckets(apt) {
  if (Array.isArray(apt.pyeongGroups) && apt.pyeongGroups.length > 0) {
    return apt.pyeongGroups;
  }
  return [apt.sizeGroup === "20" ? "20" : "30"];
}

/**
 * Strict, ambiguity-safe condition parser.
 * Explicitly FORBIDS auto-parsing bare numbers like "84", "1199", "2차", "동탄1", "7억", "20분", "8시30분".
 * Only converts tokens with explicit units & operators, and surfaces suggestion chips for ambiguous inputs.
 */
function parseSearchQuery(rawQuery, routes, areas, apartments) {
  const trimmed = String(rawQuery || "").trim();
  const result = {
    raw: trimmed,
    conditions: {}, // parsed strict filter overrides
    conditionChips: [], // human-readable labels for extracted conditions
    ambiguousSuggestions: [], // clickable suggestions for "7억", "20분", etc.
    parseWarning: "", // explicit warning for inverted range ("7~5억") or invalid decimal band ("6.5억대")
    routeExactId: null, // exact R1..R18 match (never mixes R10..R18!)
    matchedAreaIds: [],
    textTokens: [],
  };
  if (!trimmed) return result;

  const routeIdSet = new Set((routes || []).map((r) => r.id.toUpperCase()));
  const normFull = normalizeText(trimmed);

  // If the entire query directly matches a complex name or alias, do NOT parse conditions out of it!
  const directComplexHit = (apartments || []).some(
    (a) =>
      normalizeText(a.name).includes(normFull) ||
      (a.aliases || []).some((al) => normalizeText(al).includes(normFull))
  );
  if (directComplexHit && normFull.length >= 2 && !/(이하|이상|이내|억대|~|㎡|평대)/.test(trimmed)) {
    result.textTokens = trimmed.split(/\s+/).filter(Boolean);
    return result;
  }

  let working = trimmed;

  // 1) Price basis modifier + price condition (e.g., "호가 7억 이하")
  const basisMatch = working.match(/(호가|매매호가|실거래|직전실거래)\s*(\d+(?:\.\d+)?)\s*억\s*(이하|미만|이상)/);
  if (basisMatch) {
    const basisWord = basisMatch[1];
    const num = parseFloat(basisMatch[2]);
    const op = basisMatch[3];
    result.conditions.priceBasis = basisWord.includes("호가")
      ? "ASKING_MIN"
      : basisWord.includes("직전")
      ? "REAL_LATEST"
      : "REAL_AVG";
    if (op === "이상") {
      result.conditions.minPrice = num;
      result.conditionChips.push(`${getPriceBasisLabel(result.conditions.priceBasis)} ${num}억 이상`);
    } else {
      result.conditions.maxPrice = num;
      result.conditions.maxPriceExclusive = op === "미만";
      result.conditionChips.push(`${getPriceBasisLabel(result.conditions.priceBasis)} ${num}억 ${op}`);
    }
    working = working.replace(basisMatch[0], " ");
  }

  // 2) Price range: "5~7억" or "5억~7억" (detect inverted "7~5억"!)
  const priceRangeM = working.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*억?\s*[~\-]\s*(\d+(?:\.\d+)?)\s*억(?=\s|$)/);
  if (priceRangeM) {
    const lo = parseFloat(priceRangeM[1]);
    const hi = parseFloat(priceRangeM[2]);
    if (lo <= hi) {
      result.conditions.minPrice = lo;
      result.conditions.maxPrice = hi;
      result.conditions.maxPriceExclusive = false;
      result.conditionChips.push(`${lo}~${hi}억`);
      working = working.replace(priceRangeM[0], " ");
    } else {
      result.parseWarning = `가격 범위가 역전되었습니다 (${lo}~${hi}억). 예: ${hi}~${lo}억`;
    }
  }

  // 3) Price decade: exact integer "5억대" -> [5.0, 6.0); reject decimal "6.5억대" cleanly!
  const decBandM = working.match(/(?:^|\s)(\d+\.\d+)\s*억대(?=\s|$)/);
  if (decBandM) {
    result.parseWarning = `'${decBandM[1]}억대'는 지원하지 않는 형식입니다. 예: 6억대 또는 6~7억`;
  } else {
    const priceBandM = working.match(/(?:^|\s)(\d+)\s*억대(?=\s|$)/);
    if (priceBandM) {
      const base = parseInt(priceBandM[1], 10);
      result.conditions.minPrice = base;
      result.conditions.maxPrice = base + 1;
      result.conditions.maxPriceExclusive = true;
      result.conditionChips.push(`${base}억대 (${base}~${base + 1}억 미만)`);
      working = working.replace(priceBandM[0], " ");
    }
  }

  // 4) Price with Korean 천: "6억 5천 이하" or "6억5천 이하"
  const priceCheonM = working.match(/(\d+)\s*억\s*(\d+)\s*천\s*(이하|미만|이상)/);
  if (priceCheonM) {
    const val = Number((parseInt(priceCheonM[1], 10) + parseInt(priceCheonM[2], 10) / 10).toFixed(2));
    const op = priceCheonM[3];
    if (op === "이상") {
      result.conditions.minPrice = val;
    } else {
      result.conditions.maxPrice = val;
      result.conditions.maxPriceExclusive = op === "미만";
    }
    result.conditionChips.push(`${val}억 ${op}`);
    working = working.replace(priceCheonM[0], " ");
  }

  // 5) Explicit price bound: "7억 이하", "7.5억 이상", "6억 미만"
  const priceBoundM = working.match(/(\d+(?:\.\d+)?)\s*억\s*(이하|미만|이상)/);
  if (priceBoundM) {
    const val = parseFloat(priceBoundM[1]);
    const op = priceBoundM[2];
    if (op === "이상") {
      result.conditions.minPrice = val;
    } else {
      result.conditions.maxPrice = val;
      result.conditions.maxPriceExclusive = op === "미만";
    }
    result.conditionChips.push(`${val}억 ${op}`);
    working = working.replace(priceBoundM[0], " ");
  }

  // 6) Commute time explicit: "출근 20분 이내" / "출근 20분 이하" / "출근 20분"
  const commuteM = working.match(/출근\s*(\d+)\s*분(?:\s*(이내|이하))?/);
  if (commuteM) {
    const mins = parseInt(commuteM[1], 10);
    result.conditions.maxCommuteMinutes = mins;
    result.conditionChips.push(`출근 ${mins}분 이내`);
    working = working.replace(commuteM[0], " ");
  }

  // 7) Walk time explicit: "도보 5분 이내" / "도보 5분"
  const walkM = working.match(/도보\s*(\d+)\s*분(?:\s*(이내|이하))?/);
  if (walkM) {
    const mins = parseInt(walkM[1], 10);
    result.conditions.maxWalkMinutes = mins;
    result.conditionChips.push(`도보 ${mins}분 이내`);
    working = working.replace(walkM[0], " ");
  }

  // 8) Distance explicit: "300m 이내" / "500m"
  const distM = working.match(/(300|500|650)\s*m(?:\s*(이내|이하))?/i);
  if (distM) {
    const d = parseInt(distM[1], 10);
    result.conditions.maxWalkDistance = d;
    result.conditionChips.push(`정류장 ${d}m 이내`);
    working = working.replace(distM[0], " ");
  }

  // 9) Parking explicit: "주차 1.2대 이상" / "주차 1.2 이상"
  const parkM = working.match(/주차\s*(\d+(?:\.\d+)?)\s*대?\s*(이상)/);
  if (parkM) {
    const pk = parseFloat(parkM[1]);
    result.conditions.minParking = pk;
    result.conditionChips.push(`주차 ${pk}대 이상`);
    working = working.replace(parkM[0], " ");
  }

  // 10) Area m2 explicit: "84㎡" / "59㎡" / "84제곱"
  const areaM2 = working.match(/(\d{2,3})\s*(?:㎡|m2|m²|제곱)/i);
  if (areaM2) {
    const m2 = parseInt(areaM2[1], 10);
    result.conditions.exactAreaM2 = m2;
    result.conditionChips.push(`전용 ${m2}㎡`);
    working = working.replace(areaM2[0], " ");
  }

  // 11) Pyeong group explicit: "20평대", "30평대", "40평대"
  const pyeongM = working.match(/(20|30|40)\s*평대/);
  if (pyeongM) {
    result.conditions.sizeGroup = pyeongM[1];
    result.conditionChips.push(`${pyeongM[1]}평대`);
    working = working.replace(pyeongM[0], " ");
  }

  // 12) Year explicit: "2015년 이후" / "2015년 이상"
  const yearM = working.match(/(19\d{2}|20\d{2})\s*년\s*(이후|이상)/);
  if (yearM) {
    result.conditions.minYear = parseInt(yearM[1], 10);
    result.conditionChips.push(`${yearM[1]}년 이후`);
    working = working.replace(yearM[0], " ");
  }

  // 13) Ambiguous bare "7억" or "20분" -> DO NOT auto-apply; emit clickable suggestions!
  const bareEok = working.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*억(?:\s|$)/);
  if (bareEok) {
    const v = parseFloat(bareEok[1]);
    result.ambiguousSuggestions.push(
      { label: `${v}억 이하`, patch: { maxPrice: v, maxPriceExclusive: false } },
      { label: `${Math.floor(v)}억대`, patch: { minPrice: Math.floor(v), maxPrice: Math.floor(v) + 1, maxPriceExclusive: true } },
      { label: `${v}억 이상`, patch: { minPrice: v } }
    );
  }

  const bareMin = working.match(/(?:^|\s)(\d{1,2})\s*분(?:\s|$)/);
  if (bareMin) {
    const v = parseInt(bareMin[1], 10);
    result.ambiguousSuggestions.push(
      { label: `출근 ${v}분 이내`, patch: { maxCommuteMinutes: v } },
      { label: `도보 ${v}분 이내`, patch: { maxWalkMinutes: v } }
    );
  }

  // 14) Remaining tokens: check exact Route ID (R1..R18) vs text tokens
  const rawTokens = working.split(/\s+/).filter(Boolean);
  for (const tok of rawTokens) {
    const up = tok.toUpperCase();
    if (/^R\d{1,2}$/.test(up) && routeIdSet.has(up)) {
      result.routeExactId = up;
      continue;
    }
    // Skip bare ambiguous eok/min tokens from hard text matching ONLY if user clicks suggestion;
    // keep them as text tokens otherwise so typing "7억" shows helpful guidance cleanly
    result.textTokens.push(tok);
  }

  return result;
}

function buildSearchIndex(apartments, routes, areas) {
  const areaById = new Map(areas.map((a) => [a.id, a]));
  const routeById = new Map(routes.map((r) => [r.id, r]));
  const map = new Map();

  apartments.forEach((apt) => {
    const primaryAreaObj = areaById.get(apt.primaryArea);
    const secondaryAreaObjs = (apt.secondaryAreas || []).map((id) => areaById.get(id)).filter(Boolean);

    // Collect nearby routes within 650m (plus default routeId) for indexing
    const nearbyRouteIds = new Set();
    if (apt.routeId) nearbyRouteIds.add(apt.routeId);
    const nearbyStopNames = new Set();
    if (apt.stopName) nearbyStopNames.add(apt.stopName);

    for (const c of apt._routeStopCache || []) {
      if (c.dist <= 650) {
        nearbyRouteIds.add(c.routeId);
        nearbyStopNames.add(c.stopName);
      } else {
        break;
      }
    }

    const areaTokens = [];
    if (primaryAreaObj) {
      areaTokens.push(primaryAreaObj.label, primaryAreaObj.fullLabel, ...(primaryAreaObj.aliases || []));
    }
    secondaryAreaObjs.forEach((a) => {
      areaTokens.push(a.label, ...(a.aliases || []));
    });

    const routeNames = [];
    const routeDescs = [];
    for (const rid of nearbyRouteIds) {
      const r = routeById.get(rid);
      if (r) {
        routeNames.push(r.name);
        routeDescs.push(r.desc || "");
      }
    }

    const nameNorm = normalizeText(apt.name);
    const nameCho = getChoseong(apt.name);
    const aliasNorms = (apt.aliases || []).map(normalizeText);
    const aliasChos = (apt.aliases || []).map(getChoseong);
    const areaNorms = areaTokens.map(normalizeText);
    const dongNorm = normalizeText(apt.dong);
    const stopsNorm = Array.from(nearbyStopNames).map(normalizeText).join(" ");
    const subwayNorm = normalizeText(apt.subwayText || "");
    const routeNamesNorm = routeNames.map(normalizeText).join(" ");
    const sizeNorm = normalizeText(`${apt.sizeText || ""} ${apt.areaMin || ""} ${apt.areaMax || ""}`);
    const commentNorm = normalizeText(`${apt.comment || ""} ${routeDescs.join(" ")}`);

    map.set(apt.id, {
      nameNorm,
      nameCho,
      aliasNorms,
      aliasChos,
      areaNorms,
      dongNorm,
      stopsNorm,
      subwayNorm,
      routeIds: nearbyRouteIds,
      routeNamesNorm,
      sizeNorm,
      commentNorm,
    });
  });

  return map;
}

function _buildMemoIndexEntry(memo) {
  if (!hasAptMemo(memo)) return null;
  const text = typeof memo.text === "string" ? memo.text : "";
  const tags = Array.isArray(memo.tags) ? memo.tags : [];
  return {
    textNorm: normalizeText(text),
    textCho: getChoseong(text),
    tagNorms: tags.map(normalizeText).filter(Boolean),
    tagChos: tags.map(getChoseong).filter(Boolean),
  };
}

function buildMemoSearchIndex(memos) {
  const map = new Map();
  if (!memos || typeof memos !== "object") return map;
  for (const aptId of Object.keys(memos)) {
    const entry = _buildMemoIndexEntry(memos[aptId]);
    if (entry) map.set(aptId, entry);
  }
  return map;
}

function updateMemoSearchIndexEntry(memoIndex, aptId, memo) {
  if (!memoIndex || !aptId) return;
  const entry = _buildMemoIndexEntry(memo);
  if (entry) memoIndex.set(aptId, entry);
  else memoIndex.delete(aptId);
}

function scoreApartmentAgainstParsedQuery(apt, parsed, searchIndex, memoIndex = null) {
  if (!parsed || !parsed.raw) return { matched: true, score: 0, matchedMemo: false };

  const idx = searchIndex.get(apt.id);
  if (!idx) return { matched: false, score: 0, matchedMemo: false };

  // Exact route ID check (R1 never matches R10~R18!)
  if (parsed.routeExactId && !idx.routeIds.has(parsed.routeExactId)) {
    return { matched: false, score: 0, matchedMemo: false };
  }

  if (parsed.textTokens.length === 0) {
    return { matched: true, score: parsed.routeExactId ? 100 : 10, matchedMemo: false };
  }

  const memoIdx = memoIndex ? memoIndex.get(apt.id) : null;
  let totalScore = parsed.routeExactId ? 100 : 0;
  let nameHitCount = 0;
  let matchedMemo = false;

  for (const rawTok of parsed.textTokens) {
    const tokNorm = normalizeText(rawTok);
    if (!tokNorm) continue;

    let bestTokScore = 0;
    let tokMemoHit = false;
    let tokNonMemoHit = false;

    if (isPureChoseong(tokNorm)) {
      if (idx.nameCho.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, idx.nameCho.startsWith(tokNorm) ? 110 : 95);
        nameHitCount++;
        tokNonMemoHit = true;
      }
      if (idx.aliasChos.some((c) => c.includes(tokNorm))) {
        bestTokScore = Math.max(bestTokScore, 90);
        tokNonMemoHit = true;
      }
      if (memoIdx) {
        if (memoIdx.tagChos.some((c) => c === tokNorm)) {
          bestTokScore = Math.max(bestTokScore, 55);
          tokMemoHit = true;
        } else if (memoIdx.tagChos.some((c) => c.includes(tokNorm))) {
          bestTokScore = Math.max(bestTokScore, 40);
          tokMemoHit = true;
        }
        if (memoIdx.textCho && memoIdx.textCho.includes(tokNorm)) {
          bestTokScore = Math.max(bestTokScore, 15);
          tokMemoHit = true;
        }
      }
    } else {
      if (idx.nameNorm.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, idx.nameNorm.startsWith(tokNorm) ? 120 : 100);
        nameHitCount++;
        tokNonMemoHit = true;
      }
      if (idx.aliasNorms.some((a) => a.includes(tokNorm))) {
        bestTokScore = Math.max(bestTokScore, 92);
        tokNonMemoHit = true;
      }
      if (idx.areaNorms.some((a) => a === tokNorm || a.includes(tokNorm))) {
        bestTokScore = Math.max(bestTokScore, 88);
        tokNonMemoHit = true;
      }
      if (idx.dongNorm.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, 85);
        tokNonMemoHit = true;
      }
      if (idx.stopsNorm.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, 80);
        tokNonMemoHit = true;
      }
      if (idx.subwayNorm.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, 70);
        tokNonMemoHit = true;
      }
      if (idx.routeNamesNorm.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, 70);
        tokNonMemoHit = true;
      }
      if (idx.sizeNorm.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, 60);
        tokNonMemoHit = true;
      }
      if (idx.commentNorm.includes(tokNorm)) {
        bestTokScore = Math.max(bestTokScore, 25);
        tokNonMemoHit = true;
      }
      if (memoIdx) {
        if (memoIdx.tagNorms.some((t) => t === tokNorm)) {
          bestTokScore = Math.max(bestTokScore, 55);
          tokMemoHit = true;
        } else if (memoIdx.tagNorms.some((t) => t.includes(tokNorm))) {
          bestTokScore = Math.max(bestTokScore, 40);
          tokMemoHit = true;
        }
        if (memoIdx.textNorm && memoIdx.textNorm.includes(tokNorm)) {
          bestTokScore = Math.max(bestTokScore, 20);
          tokMemoHit = true;
        }
      }
    }

    if (bestTokScore === 0) {
      return { matched: false, score: 0, matchedMemo: false };
    }
    if (tokMemoHit && !tokNonMemoHit) {
      matchedMemo = true;
    }
    totalScore += bestTokScore;
  }

  // Bonus when ALL tokens match inside complex name (e.g. "망포 쌍용" -> 망포쌍용에듀파크 #1)
  if (parsed.textTokens.length >= 2 && nameHitCount === parsed.textTokens.length) {
    totalScore += 60;
  }

  return { matched: true, score: totalScore, matchedMemo };
}

function buildAutocompleteData(rawQuery, ctx) {
  const { apartments, routes, areas, landmarks, searchIndex, memoIndex, visibleIdSet, commuteById, recentSearches } = ctx;
  const trimmed = String(rawQuery || "").trim();

  if (!trimmed) {
    return {
      mode: "empty",
      recentSearches: recentSearches || [],
      quickExamples: [
        { label: "망포 쌍용", query: "망포 쌍용" },
        { label: "ㅁㅍㅆㅇ (초성)", query: "ㅁㅍㅆㅇ" },
        { label: "광교", query: "광교" },
        { label: "R1", query: "R1" },
        { label: "망포 7억 이하 출근 20분", query: "망포 7억 이하 출근 20분" },
        { label: "5억대", query: "5억대" },
      ],
    };
  }

  const parsed = parseSearchQuery(trimmed, routes, areas, apartments);
  const qNorm = normalizeText(trimmed);
  const qCho = isPureChoseong(qNorm) ? qNorm : null;

  // 1) Living areas matching query (separate 소재 단지 vs 셔틀 연결 인접 단지!)
  const matchedAreas = [];
  const shuttleLinkedAdjacent = [];

  for (const area of areas) {
    const labelNorm = normalizeText(area.label);
    const aliasNorms = [labelNorm, normalizeText(area.fullLabel), ...(area.aliases || []).map(normalizeText)];
    const hit = qCho
      ? getChoseong(area.label).includes(qCho)
      : aliasNorms.some((a) => a === qNorm || (qNorm.length >= 2 && a.includes(qNorm)));

    // Keep 동탄 vs 신동탄 and 영통 vs 신영통 strictly separated!
    if (qNorm === "동탄" && area.id === "SHINYEONGTONG") continue;
    if (qNorm === "영통" && area.id === "SHINYEONGTONG") continue;

    if (hit) {
      const residentApts = apartments.filter(
        (a) => a.primaryArea === area.id || (a.secondaryAreas || []).includes(area.id)
      );
      matchedAreas.push({
        type: "area",
        id: area.id,
        label: area.label,
        fullLabel: area.fullLabel,
        count: residentApts.length,
      });

      // Find adjacent non-resident complexes connected via shuttle/stop/comment mentioning this area
      const residentSet = new Set(residentApts.map((a) => a.id));
      const adj = apartments.filter((a) => {
        if (residentSet.has(a.id)) return false;
        const idx = searchIndex.get(a.id);
        return idx && (idx.routeNamesNorm.includes(labelNorm) || idx.stopsNorm.includes(labelNorm));
      });
      if (adj.length > 0 && matchedAreas.length === 1) {
        shuttleLinkedAdjacent.push({
          type: "adjacentArea",
          areaLabel: area.label,
          aptIds: adj.map((a) => a.id),
          count: adj.length,
          sampleNames: adj.slice(0, 3).map((a) => a.name).join(", "),
        });
      }
    }
  }

  // 2) Routes matching query (exact R1 priority!)
  const matchedRoutes = [];
  for (const r of routes) {
    const idUp = r.id.toUpperCase();
    const rNameNorm = normalizeText(r.name);
    const stopsNorm = (r.stops || []).map((s) => normalizeText(s.name)).join(" ");
    let score = 0;
    if (trimmed.toUpperCase() === idUp || parsed.routeExactId === idUp) {
      score = 200;
    } else if (!/^R\d{1,2}$/i.test(trimmed)) {
      if (qCho ? getChoseong(r.name).includes(qCho) : rNameNorm.includes(qNorm)) score = 100;
      else if (!qCho && stopsNorm.includes(qNorm)) score = 70;
    }
    if (score > 0) {
      matchedRoutes.push({ type: "route", route: r, score });
    }
  }
  matchedRoutes.sort((a, b) => b.score - a.score);

  // 3) Stops matching query (deduplicated)
  const matchedStops = [];
  if (!/^R\d{1,2}$/i.test(trimmed) && qNorm.length >= 2) {
    const seenStop = new Set();
    for (const r of routes) {
      for (const s of r.stops || []) {
        if (isCampusStopName(s.name)) continue;
        const sNorm = normalizeText(s.name);
        const hit = qCho ? getChoseong(s.name).includes(qCho) : sNorm.includes(qNorm);
        if (hit && !seenStop.has(s.name)) {
          seenStop.add(s.name);
          matchedStops.push({
            type: "stop",
            stopName: s.name,
            lat: s.lat,
            lng: s.lng,
            routeId: r.id,
            routeName: r.name,
            stopKey: makeStopKey(s.lat, s.lng),
          });
        }
      }
    }
  }

  // 4) Subway stations (registered landmarks)
  const matchedSubways = [];
  for (const st of landmarks?.subwayStations || []) {
    const stNorm = normalizeText(st.name);
    if (qCho ? getChoseong(st.name).includes(qCho) : stNorm.includes(qNorm)) {
      matchedSubways.push({ type: "subway", station: st });
    }
  }

  // 5) Apartments (even those currently hidden by filters!)
  const matchedApts = [];
  for (const apt of apartments) {
    const res = scoreApartmentAgainstParsedQuery(apt, parsed, searchIndex, memoIndex || null);
    if (res.matched && res.score > 0) {
      matchedApts.push({
        type: "apartment",
        apt,
        score: res.score,
        matchedMemo: Boolean(res.matchedMemo),
        hiddenByFilters: visibleIdSet ? !visibleIdSet.has(apt.id) : false,
        commuteMin: commuteById?.get(apt.id)?.totalCommuteMin ?? null,
      });
    }
  }
  matchedApts.sort((a, b) => b.score - a.score || (a.commuteMin ?? 999) - (b.commuteMin ?? 999));

  return {
    mode: "results",
    parsed,
    parseWarning: parsed.parseWarning || "",
    ambiguousSuggestions: parsed.ambiguousSuggestions,
    conditionChips: parsed.conditionChips,
    areas: matchedAreas.slice(0, 4),
    adjacentAreas: shuttleLinkedAdjacent.slice(0, 2),
    apartments: matchedApts.slice(0, 6),
    subways: matchedSubways.slice(0, 2),
    stops: matchedStops.slice(0, 4),
    routes: matchedRoutes.slice(0, 4).map((x) => x.route),
  };
}
