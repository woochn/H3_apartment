// Unified Filter, Sort (Null-Last), Active Chips & Zero-Result Relaxation Selectors
function resolveEffectiveFilters(state, parsedQuery) {
  const f = state.filters;
  const qc = (parsedQuery && parsedQuery.conditions) || {};
  const sizeGroups = f.sizeGroups.slice();
  if (qc.sizeGroup && !sizeGroups.includes(qc.sizeGroup)) {
    sizeGroups.push(qc.sizeGroup);
  }
  return {
    areas: f.areas,
    priceBasis: qc.priceBasis || f.priceBasis,
    minPrice: qc.minPrice !== undefined ? qc.minPrice : f.minPrice,
    maxPrice: qc.maxPrice !== undefined ? qc.maxPrice : f.maxPrice,
    maxPriceExclusive:
      qc.maxPrice !== undefined ? Boolean(qc.maxPriceExclusive) : Boolean(f.maxPriceExclusive),
    sizeGroups,
    exactAreaM2: qc.exactAreaM2 !== undefined ? qc.exactAreaM2 : f.exactAreaM2,
    minParking: qc.minParking !== undefined ? qc.minParking : f.minParking,
    minYear: qc.minYear !== undefined ? qc.minYear : f.minYear,
    maxYear: f.maxYear,
    minHouseholds: f.minHouseholds,
    maxWalkDistance: qc.maxWalkDistance !== undefined ? qc.maxWalkDistance : f.maxWalkDistance,
    maxWalkMinutes: qc.maxWalkMinutes !== undefined ? qc.maxWalkMinutes : f.maxWalkMinutes,
    maxCommuteMinutes: qc.maxCommuteMinutes !== undefined ? qc.maxCommuteMinutes : f.maxCommuteMinutes,
    scheduleType: f.scheduleType || "regular",
    arrivalTarget: f.arrivalTarget,
    arrivalWindowMin: f.arrivalWindowMin || 30,
    maxJeonseGap: f.maxJeonseGap,
    maxNeededFund: f.maxNeededFund,
    onlyHasRealPrice: f.onlyHasRealPrice,
    onlyHasAsking: f.onlyHasAsking,
    onlyHasJeonse: f.onlyHasJeonse,
    onlyAreaMatched: f.onlyAreaMatched,
    onlyAskBelowReal: f.onlyAskBelowReal,
    onlyHasMemo: Boolean(f.onlyHasMemo),
    includedRouteIds: f.includedRouteIds,
    bounds: f.bounds,
    favoritesOnly: f.favoritesOnly,
    explicitAptIds: f.explicitAptIds ? new Set(f.explicitAptIds) : null,
    explicitAptLabel: f.explicitAptLabel || "",
  };
}

/**
 * Single unified non-area predicate used by BOTH `filtered` and `areaCounts`
 * (guarantees living-area chip counts can NEVER diverge from result list!).
 */
function matchesNonAreaFilters(apt, commute, fin, state, ef, parsedQuery, searchIndex, memoIndex = null) {
  if (!commute || !commute.hasReachableStop) return { ok: false, score: 0 };

  if (ef.explicitAptIds && !ef.explicitAptIds.has(apt.id)) return { ok: false, score: 0 };

  if (ef.scheduleType === "shift" && !commute.hasEligibleRoute) return { ok: false, score: 0 };
  if (ef.arrivalTarget && !commute.hasEligibleRoute) return { ok: false, score: 0 };
  if (ef.maxCommuteMinutes !== null && ef.maxCommuteMinutes !== undefined) {
    if (commute.totalCommuteMin === null || commute.totalCommuteMin > ef.maxCommuteMinutes) {
      return { ok: false, score: 0 };
    }
  }

  if (ef.favoritesOnly && !state.favorites.has(apt.id)) return { ok: false, score: 0 };
  if (ef.onlyHasMemo) {
    const memo = state.memos && Object.prototype.hasOwnProperty.call(state.memos, apt.id) ? state.memos[apt.id] : null;
    if (!hasAptMemo(memo)) return { ok: false, score: 0 };
  }

  // Price bounds (NEVER pass missing-price apartments when price filter is set!)
  const activePrice = fin.activePrice;
  if (ef.minPrice !== null && ef.minPrice !== undefined) {
    if (activePrice === null || activePrice < ef.minPrice) return { ok: false, score: 0 };
  }
  if (ef.maxPrice !== null && ef.maxPrice !== undefined) {
    if (activePrice === null) return { ok: false, score: 0 };
    if (ef.maxPriceExclusive ? activePrice >= ef.maxPrice : activePrice > ef.maxPrice) {
      return { ok: false, score: 0 };
    }
  }

  // Size groups (accurate pyeongGroups) & exact exclusive area m2
  if (ef.sizeGroups && ef.sizeGroups.length > 0) {
    const buckets = getAptSizeBuckets(apt);
    if (!buckets.some((b) => ef.sizeGroups.includes(b))) return { ok: false, score: 0 };
  }
  if (ef.exactAreaM2 !== null && ef.exactAreaM2 !== undefined) {
    const target = Number(ef.exactAreaM2);
    const knownAreas = Array.isArray(apt.exclusiveAreasM2) ? apt.exclusiveAreasM2 : [];
    const exactHit =
      knownAreas.some((m2) => Math.abs(m2 - target) <= 3) ||
      (apt.sizeText || "").includes(String(target));
    if (!exactHit) return { ok: false, score: 0 };
  }

  if (ef.minParking !== null && ef.minParking !== undefined) {
    if (apt.parking === null || apt.parking < ef.minParking) return { ok: false, score: 0 };
  }
  if (ef.minYear !== null && ef.minYear !== undefined) {
    if (!apt.year || apt.year < ef.minYear) return { ok: false, score: 0 };
  }
  if (ef.maxYear !== null && ef.maxYear !== undefined) {
    if (!apt.year || apt.year > ef.maxYear) return { ok: false, score: 0 };
  }
  if (ef.minHouseholds !== null && ef.minHouseholds !== undefined) {
    if (!apt.households || apt.households < ef.minHouseholds) return { ok: false, score: 0 };
  }
  if (ef.maxJeonseGap !== null && ef.maxJeonseGap !== undefined) {
    if (fin.jeonseGapEok === null || fin.jeonseGapEok > ef.maxJeonseGap) return { ok: false, score: 0 };
  }
  if (ef.maxNeededFund !== null && ef.maxNeededFund !== undefined) {
    if (fin.neededFund === null || fin.neededFund > ef.maxNeededFund) return { ok: false, score: 0 };
  }

  if (ef.onlyHasRealPrice && apt.realPriceAvgEok === null) return { ok: false, score: 0 };
  if (ef.onlyHasAsking && apt.askingMinEok === null) return { ok: false, score: 0 };
  if (ef.onlyHasJeonse && apt.leaseMinEok === null) return { ok: false, score: 0 };
  if (ef.onlyAreaMatched && !apt.priceMeta.dealAreaMatched) return { ok: false, score: 0 };
  if (ef.onlyAskBelowReal && !(fin.spreadReferenceValid && fin.spreadEok < 0)) {
    return { ok: false, score: 0 };
  }

  if (ef.bounds) {
    const b = ef.bounds;
    if (apt.lat < b.south || apt.lat > b.north || apt.lng < b.west || apt.lng > b.east) {
      return { ok: false, score: 0 };
    }
  }

  // If parseWarning occurred (e.g., inverted "7~5억" or "6.5억대"), do NOT return all 158 silently
  if (parsedQuery && parsedQuery.parseWarning) {
    return { ok: false, score: 0 };
  }

  const qMatch = scoreApartmentAgainstParsedQuery(apt, parsedQuery, searchIndex, memoIndex);
  if (!qMatch.matched) return { ok: false, score: 0 };

  return { ok: true, score: qMatch.score };
}

function compareNullable(va, vb, asc = true) {
  const aNull = va === null || va === undefined || !Number.isFinite(va);
  const bNull = vb === null || vb === undefined || !Number.isFinite(vb);
  if (aNull && bNull) return 0;
  if (aNull) return 1; // Always sink missing values to bottom regardless of direction!
  if (bNull) return -1;
  return asc ? va - vb : vb - va;
}

function evaluateDataset(apartments, routes, areas, state, searchIndex, overrideFilters = null, memoIndex = null) {
  const routesById = new Map(routes.map((r) => [r.id, r]));
  const parsedQuery = parseSearchQuery(state.query, routes, areas, apartments);
  const ef = overrideFilters || resolveEffectiveFilters(state, parsedQuery);
  const resolvedMemoIndex =
    memoIndex ||
    (state.memos && Object.keys(state.memos).length > 0 && typeof buildMemoSearchIndex === "function"
      ? buildMemoSearchIndex(state.memos)
      : null);
  const commuteById = new Map();
  const financeById = new Map();
  const scoreById = new Map();
  const filtered = [];
  const areaCounts = new Map(areas.map((ar) => [ar.id, 0]));
  let totalAllAreas = 0;

  for (const apt of apartments) {
    const commute = evaluateApartmentCommute(
      apt,
      routesById,
      ef,
      state.walkBufferMin,
      parsedQuery.routeExactId
    );
    const fin = calcFinanceInfo(apt, ef.priceBasis, state.cashEok);
    commuteById.set(apt.id, commute);
    financeById.set(apt.id, fin);

    const baseRes = matchesNonAreaFilters(apt, commute, fin, state, ef, parsedQuery, searchIndex, resolvedMemoIndex);
    if (!baseRes.ok) continue;

    // Count for living area chips (exact same base predicate!)
    totalAllAreas++;
    const countedAreas = new Set([apt.primaryArea, ...(apt.secondaryAreas || [])]);
    countedAreas.forEach((aid) => {
      if (areaCounts.has(aid)) areaCounts.set(aid, areaCounts.get(aid) + 1);
    });

    // Apply living area selection (multi-select OR)
    if (ef.areas && ef.areas.length > 0) {
      const inArea =
        ef.areas.includes(apt.primaryArea) ||
        (apt.secondaryAreas || []).some((sec) => ef.areas.includes(sec));
      if (!inArea) continue;
    }

    scoreById.set(apt.id, baseRes.score);
    filtered.push(apt);
  }

  // Sort results (null-safe: missing values ALWAYS sink to bottom!)
  const sortKey = state.sortKey || "COMMUTE_ASC";
  const isAsc = state.sortDir !== "desc";
  const hasQuery = Boolean(parsedQuery.raw && parsedQuery.textTokens.length > 0);

  filtered.sort((a, b) => {
    if (hasQuery && (sortKey === "DEFAULT" || sortKey === "COMMUTE_ASC")) {
      const sd = (scoreById.get(b.id) || 0) - (scoreById.get(a.id) || 0);
      if (Math.abs(sd) >= 15) return sd;
    }

    const ca = commuteById.get(a.id);
    const cb = commuteById.get(b.id);
    const fa = financeById.get(a.id);
    const fb = financeById.get(b.id);

    switch (sortKey) {
      case "COMMUTE_ASC":
        return (
          compareNullable(ca?.totalCommuteMin, cb?.totalCommuteMin, isAsc) ||
          compareNullable(ca?.walkDist, cb?.walkDist, true)
        );
      case "PRICE_ASC":
        return compareNullable(fa?.activePrice, fb?.activePrice, isAsc);
      case "PRICE_DESC":
        return compareNullable(fa?.activePrice, fb?.activePrice, !isAsc);
      case "REAL_AVG_ASC":
        return compareNullable(a.realPriceAvgEok, b.realPriceAvgEok, isAsc);
      case "ASKING_ASC":
        return compareNullable(a.askingMinEok, b.askingMinEok, isAsc);
      case "SPREAD_ASC":
        return compareNullable(fa?.spreadEok, fb?.spreadEok, isAsc);
      case "JEONSE_GAP_ASC":
        return compareNullable(fa?.jeonseGapEok, fb?.jeonseGapEok, isAsc);
      case "JEONSE_ASC":
        return compareNullable(a.leaseMinEok, b.leaseMinEok, isAsc);
      case "WALK_ASC":
        return compareNullable(ca?.walkDist, cb?.walkDist, isAsc);
      case "PARKING_DESC":
        return compareNullable(a.parking, b.parking, !isAsc);
      case "YEAR_DESC":
        return compareNullable(a.year, b.year, !isAsc);
      case "FUND_ASC":
        return compareNullable(fa?.neededFund, fb?.neededFund, isAsc);
      case "NAME_ASC":
        return a.name.localeCompare(b.name, "ko") * (isAsc ? 1 : -1);
      case "AREA_ASC":
        return getShortAreaLabel(a.primaryArea).localeCompare(getShortAreaLabel(b.primaryArea), "ko") * (isAsc ? 1 : -1);
      default:
        return 0;
    }
  });

  return {
    parsedQuery,
    effectiveFilters: ef,
    filtered,
    visibleIdSet: new Set(filtered.map((a) => a.id)),
    commuteById,
    financeById,
    areaCounts,
    totalAllAreas,
  };
}

function buildActiveFilterChips(state, routes, parsedQuery) {
  const f = state.filters;
  const chips = [];

  if (state.query.trim()) {
    chips.push({ key: "query", label: `검색 "${state.query.trim()}"` });
  }
  if (f.explicitAptIds && f.explicitAptIds.length > 0) {
    chips.push({
      key: "explicitAptIds",
      label: f.explicitAptLabel || `지정 단지 (${f.explicitAptIds.length}개)`,
    });
  }
  f.areas.forEach((aid) => {
    chips.push({ key: `area:${aid}`, label: `생활권 ${getShortAreaLabel(aid)}` });
  });
  if (f.minPrice !== null || f.maxPrice !== null) {
    const basis = getPriceBasisLabel(f.priceBasis);
    let rangeTxt = "";
    if (f.minPrice !== null && f.maxPrice !== null) {
      rangeTxt = f.maxPriceExclusive ? `${f.minPrice}억대` : `${f.minPrice}~${f.maxPrice}억`;
    } else if (f.maxPrice !== null) {
      rangeTxt = `${f.maxPrice}억 ${f.maxPriceExclusive ? "미만" : "이하"}`;
    } else {
      rangeTxt = `${f.minPrice}억 이상`;
    }
    chips.push({ key: "price", label: `${basis} ${rangeTxt}` });
  }
  if (f.sizeGroups.length > 0) {
    chips.push({ key: "size", label: `평형 ${f.sizeGroups.map((s) => `${s}평대`).join("·")}` });
  }
  if (f.exactAreaM2 !== null) {
    chips.push({ key: "exactAreaM2", label: `전용 ${f.exactAreaM2}㎡` });
  }
  if (f.maxCommuteMinutes !== null) {
    chips.push({ key: "maxCommuteMinutes", label: `출근 ${f.maxCommuteMinutes}분 이내` });
  }
  if (f.maxWalkDistance !== null) {
    chips.push({ key: "maxWalkDistance", label: `정류장 ${f.maxWalkDistance}m` });
  }
  if (f.maxWalkMinutes !== null) {
    chips.push({ key: "maxWalkMinutes", label: `도보 ${f.maxWalkMinutes}분 이내` });
  }
  if (f.arrivalTarget) {
    chips.push({ key: "arrivalTarget", label: `H3 ${f.arrivalTarget} 도착` });
  }
  if (f.scheduleType === "all") {
    chips.push({ key: "scheduleType", label: "정규+교대조 포함" });
  } else if (f.scheduleType === "shift") {
    chips.push({ key: "scheduleType", label: "교대조 배차만" });
  }
  if (f.includedRouteIds.size < routes.length) {
    chips.push({ key: "routes", label: `노선 ${f.includedRouteIds.size}/${routes.length}개` });
  }
  if (f.minParking !== null) {
    chips.push({ key: "minParking", label: `주차 ${f.minParking}대 이상` });
  }
  if (f.minYear !== null || f.maxYear !== null) {
    chips.push({ key: "year", label: `준공 ${f.minYear || ""}~${f.maxYear || ""}` });
  }
  if (f.minHouseholds !== null) {
    chips.push({ key: "minHouseholds", label: `${f.minHouseholds}세대 이상` });
  }
  if (f.maxJeonseGap !== null) {
    chips.push({ key: "maxJeonseGap", label: `전세차액 ${f.maxJeonseGap}억 이하` });
  }
  if (f.maxNeededFund !== null) {
    chips.push({ key: "maxNeededFund", label: `추가자금 ${f.maxNeededFund}억 이하` });
  }
  if (f.onlyHasRealPrice) chips.push({ key: "onlyHasRealPrice", label: "실거래 확인" });
  if (f.onlyHasAsking) chips.push({ key: "onlyHasAsking", label: "매매 호가 있음" });
  if (f.onlyHasJeonse) chips.push({ key: "onlyHasJeonse", label: "전세 호가 있음" });
  if (f.onlyAreaMatched) chips.push({ key: "onlyAreaMatched", label: "대상 면적 일치" });
  if (f.onlyAskBelowReal) chips.push({ key: "onlyAskBelowReal", label: "실거래보다 낮은 호가(참고)" });
  if (f.onlyHasMemo) chips.push({ key: "onlyHasMemo", label: "메모 있는 단지만" });
  if (f.bounds) chips.push({ key: "bounds", label: "현재 지도 영역" });
  if (f.favoritesOnly) chips.push({ key: "favoritesOnly", label: "찜한 단지만" });

  if (parsedQuery && parsedQuery.conditionChips.length > 0) {
    parsedQuery.conditionChips.forEach((lbl) => {
      chips.push({ key: "query", label: `검색조건: ${lbl}` });
    });
  }

  return chips;
}

function computeRelaxationSuggestions(apartments, routes, areas, state, searchIndex, memoIndex = null) {
  const candidates = [];
  const f = state.filters;

  const tryRelax = (label, key, mutator) => {
    const clone = {
      ...state,
      filters: {
        ...f,
        areas: f.areas.slice(),
        sizeGroups: f.sizeGroups.slice(),
        includedRouteIds: new Set(f.includedRouteIds),
        explicitAptIds: f.explicitAptIds ? f.explicitAptIds.slice() : null,
      },
    };
    mutator(clone);
    const res = evaluateDataset(apartments, routes, areas, clone, searchIndex, null, memoIndex);
    if (res.filtered.length > 0) {
      candidates.push({ label, key, count: res.filtered.length });
    }
  };

  if (f.explicitAptIds) {
    tryRelax("인접 단지 제한 해제", "explicitAptIds", (s) => { s.filters.explicitAptIds = null; });
  }
  if (f.bounds) {
    tryRelax("지도 영역 제한 해제", "bounds", (s) => { s.filters.bounds = null; });
  }
  if (f.maxPrice !== null) {
    const nextMax = Number((f.maxPrice + 1).toFixed(1));
    tryRelax(`가격 상한 ${nextMax}억으로 완화`, "relaxPrice", (s) => {
      s.filters.maxPrice = nextMax;
      s.filters.maxPriceExclusive = false;
    });
  }
  if (f.maxCommuteMinutes !== null) {
    const nextMin = f.maxCommuteMinutes + 5;
    tryRelax(`출근 ${nextMin}분 이내로 완화`, "relaxCommute", (s) => {
      s.filters.maxCommuteMinutes = nextMin;
    });
  }
  if (f.maxWalkDistance !== null) {
    tryRelax("정류장 거리 조건 해제", "maxWalkDistance", (s) => { s.filters.maxWalkDistance = null; });
  }
  if (f.minParking !== null) {
    tryRelax("주차 조건 해제", "minParking", (s) => { s.filters.minParking = null; });
  }
  if (f.arrivalTarget) {
    tryRelax("H3 도착시각 조건 해제", "arrivalTarget", (s) => { s.filters.arrivalTarget = null; });
  }
  if (f.includedRouteIds.size < routes.length) {
    tryRelax("전체 셔틀 노선 포함", "routes", (s) => {
      s.filters.includedRouteIds = new Set(routes.map((r) => r.id));
    });
  }
  if (f.favoritesOnly) {
    tryRelax("찜한 단지만 필터 해제", "favoritesOnly", (s) => { s.filters.favoritesOnly = false; });
  }
  if (f.onlyHasMemo) {
    tryRelax("메모 있는 단지만 해제", "onlyHasMemo", (s) => { s.filters.onlyHasMemo = false; });
  }

  return candidates.sort((a, b) => b.count - a.count).slice(0, 4);
}
