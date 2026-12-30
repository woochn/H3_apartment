// Price Merging (No Fake 5.5 Fallback), Hogangnono Link, Item 2 Analytics/Jeonse Hydration & Finance Math
function _finitePos(val) {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}

function _finiteNum(val) {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function _nonNegInt(val) {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
}

function _cleanYmdDate(val) {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return /^\d{4}\.\d{2}\.\d{2}$/.test(trimmed) ? trimmed : null;
}

function getHogangnonoUrl(apt) {
  const name = typeof apt?.name === "string" ? apt.name.normalize("NFC").trim() : "";
  if (!name) return null;

  const address =
    typeof apt?.dong === "string" ? apt.dong.replace(/\([^)]*\)/g, " ").trim() : "";
  const dongMatch = address.match(/(?:^|\s)([가-힣0-9]+동)$/);
  const dong = dongMatch ? dongMatch[1] : "";
  const query = dong && !name.includes(dong) ? `${dong} ${name}` : name;
  return `https://hogangnono.com/search?q=${encodeURIComponent(query)}`;
}

function _sanitizePriceAnalytics(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const dealCount1y =
    typeof raw.dealCount1y === "number"
      ? _nonNegInt(raw.dealCount1y)
      : _nonNegInt(raw.count1y);
  const rawTrend = Array.isArray(raw.monthlyTrend) ? raw.monthlyTrend : [];
  const monthlyTrend = [];
  for (const pt of rawTrend) {
    if (!pt || typeof pt !== "object" || typeof pt.ym !== "string") continue;
    const ymClean = pt.ym.trim().replace("-", ".");
    if (!/^\d{4}\.\d{2}$/.test(ymClean)) continue;
    const count = _nonNegInt(pt.count);
    const avgEok = count > 0 ? _finitePos(pt.avgEok) : null;
    monthlyTrend.push({
      ym: ymClean,
      avgEok,
      minEok: count > 0 ? _finitePos(pt.minEok) : null,
      maxEok: count > 0 ? _finitePos(pt.maxEok) : null,
      count,
    });
  }

  return {
    windowMonths: _nonNegInt(raw.windowMonths) || 12,
    dealCount1y,
    avg1yEok: _finitePos(raw.avg1yEok),
    min1yEok: _finitePos(raw.min1yEok),
    min1yDate: _cleanYmdDate(raw.min1yDate),
    peak1yEok: _finitePos(raw.peak1yEok),
    peak1yDate: _cleanYmdDate(raw.peak1yDate),
    peak1yFloor: typeof raw.peak1yFloor === "string" && raw.peak1yFloor ? raw.peak1yFloor : null,
    peak1yMan: _finitePos(raw.peak1yMan),
    latest1yEok: _finitePos(raw.latest1yEok),
    latest1yDate: _cleanYmdDate(raw.latest1yDate),
    latest1yAreaM2: _finitePos(raw.latest1yAreaM2),
    vsPeakPct: _finiteNum(raw.vsPeakPct),
    isNewHigh1y: raw.isNewHigh1y === true,
    latestDeltaEok: _finiteNum(raw.latestDeltaEok),
    latestDeltaMan: _finiteNum(raw.latestDeltaMan),
    latestDeltaPct: _finiteNum(raw.latestDeltaPct),
    priorDealDate: _cleanYmdDate(raw.priorDealDate),
    analyticsComparable:
      typeof raw.analyticsComparable === "boolean" ? raw.analyticsComparable : null,
    analyticsAreaM2: _finitePos(raw.analyticsAreaM2),
    monthlyTrend,
  };
}

function _sanitizeRecentDeals(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const d of raw) {
    if (!d || typeof d !== "object") continue;
    const priceEok = _finitePos(d.priceEok);
    if (priceEok === null) continue;
    out.push({
      date: typeof d.date === "string" ? d.date : "",
      priceEok,
      priceText: typeof d.priceText === "string" && d.priceText ? d.priceText : formatEokCompact(priceEok),
      rawAmount: typeof d.rawAmount === "string" ? d.rawAmount : "",
      areaM2: _finitePos(d.areaM2),
      floor: d.floor !== undefined && d.floor !== null ? String(d.floor) : "-",
      dealType: typeof d.dealType === "string" ? d.dealType : "",
    });
  }
  return out;
}

function _sanitizeJeonseDeals(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const d of raw) {
    if (!d || typeof d !== "object") continue;
    const priceEok = _finitePos(d.priceEok);
    if (priceEok === null) continue;
    out.push({
      date: typeof d.date === "string" ? d.date : "",
      priceEok,
      priceText: typeof d.priceText === "string" && d.priceText ? d.priceText : formatEokCompact(priceEok),
      areaM2: _finitePos(d.areaM2),
      floor: d.floor !== undefined && d.floor !== null ? String(d.floor) : "-",
      contractType: typeof d.contractType === "string" ? d.contractType : "",
      renewalRightUsed: typeof d.renewalRightUsed === "boolean" ? d.renewalRightUsed : null,
    });
  }
  return out;
}

function hydrateApartmentsWithPrices(staticApartments, payload) {
  const priceMap = (payload && payload.apartments) || {};
  let hasPrevCachedItems = false;

  const merged = staticApartments.map((base) => {
    const p = priceMap[base.id] || {};
    const meta = p.priceMeta && typeof p.priceMeta === "object" ? p.priceMeta : {};

    const realAvg = _finitePos(p.realPriceAvgEok);
    const realLatest = _finitePos(p.realPriceLatestEok);
    const askMin = _finitePos(p.askingMinEok);
    const askMax = _finitePos(p.askingMaxEok);
    const leaseMin = _finitePos(p.leaseMinEok) ?? parseEokText(p.leaseMinText);

    const recentDeals = _sanitizeRecentDeals(p.recentDeals);
    const priceAnalytics = _sanitizePriceAnalytics(p.priceAnalytics);

    const realJeonseLatestEok = _finitePos(p.realJeonseLatestEok);
    const realJeonseAvgEok = _finitePos(p.realJeonseAvgEok);
    const realJeonseNewAvgEok = _finitePos(p.realJeonseNewAvgEok);
    const realJeonseCount = _nonNegInt(p.realJeonseCount);
    const recentJeonseDeals = _sanitizeJeonseDeals(p.recentJeonseDeals);
    const jeonseRatioSource =
      p.jeonseRatioSource === "molit_rent" || p.jeonseRatioSource === "naver_asking"
        ? p.jeonseRatioSource
        : null;
    const jeonseRatioPct = jeonseRatioSource ? _finitePos(p.jeonseRatioPct) : null;

    // Detect area mismatch directly from recentDeals if priceMeta not yet populated
    let dealAreaMatched = typeof meta.dealAreaMatched === "boolean" ? meta.dealAreaMatched : true;
    if (
      typeof meta.dealAreaMatched !== "boolean" &&
      recentDeals.length > 0 &&
      base.areaMin != null &&
      base.areaMax != null
    ) {
      const anyOutside = recentDeals.some(
        (d) => typeof d.areaM2 === "number" && (d.areaM2 < base.areaMin || d.areaM2 > base.areaMax)
      );
      if (anyOutside) dealAreaMatched = false;
    }

    const usedPreviousJeonse = Boolean(meta.usedPreviousJeonse || meta.usedPreviousRent);
    if (meta.usedPreviousReal || meta.usedPreviousAsking || usedPreviousJeonse) {
      hasPrevCachedItems = true;
    }

    const spreadEok =
      askMin !== null && realAvg !== null ? Number((askMin - realAvg).toFixed(2)) : null;
    const spreadPct =
      spreadEok !== null && realAvg > 0 ? Number(((spreadEok / realAvg) * 100).toFixed(1)) : null;

    const jeonseGapEok =
      askMin !== null && leaseMin !== null
        ? Number((askMin - leaseMin).toFixed(2))
        : _finiteNum(p.gapMinEok);

    return {
      ...base,
      realPriceAvgEok: realAvg,
      realPriceLatestEok: realLatest,
      realPriceLatestText: p.realPriceLatestText || (realLatest ? formatEokCompact(realLatest) : "최근 거래 없음"),
      realPriceRangeText: p.realPriceRangeText || "-",
      totalDealsYear: _nonNegInt(p.totalDealsYear),
      recentDeals,
      priceAnalytics,
      realJeonseLatestEok,
      realJeonseLatestText:
        typeof p.realJeonseLatestText === "string" && p.realJeonseLatestText
          ? p.realJeonseLatestText
          : realJeonseLatestEok !== null
          ? formatEokCompact(realJeonseLatestEok)
          : "최근 전세 없음",
      realJeonseAvgEok,
      realJeonseNewAvgEok,
      realJeonseCount,
      recentJeonseDeals,
      jeonseRatioPct,
      jeonseRatioSource,
      askingMinEok: askMin,
      askingMaxEok: askMax,
      askingPriceText: p.askingPriceText || (askMin ? `최저 ${formatEokCompact(askMin)}` : "매물 없음"),
      dealArticleCount: _nonNegInt(p.dealArticleCount),
      leaseMinEok: leaseMin,
      leaseMinText: p.leaseMinText || (leaseMin ? formatEokCompact(leaseMin) : "-"),
      leaseArticleCount: _nonNegInt(p.leaseArticleCount),
      spreadEok,
      spreadPct,
      jeonseGapEok,
      priceMeta: {
        dealAreaMatched,
        dealSampleCount: recentDeals.length,
        analyticsComparable:
          typeof meta.analyticsComparable === "boolean"
            ? meta.analyticsComparable
            : priceAnalytics
            ? priceAnalytics.analyticsComparable
            : null,
        analyticsAreaM2:
          _finitePos(meta.analyticsAreaM2) ??
          (priceAnalytics ? priceAnalytics.analyticsAreaM2 : null),
        analyticsAsOf: typeof meta.analyticsAsOf === "string" ? meta.analyticsAsOf : "",
        tradeWindowComplete:
          typeof meta.tradeWindowComplete === "boolean" ? meta.tradeWindowComplete : null,
        rentWindowComplete:
          typeof meta.rentWindowComplete === "boolean" ? meta.rentWindowComplete : null,
        askingRawMinEok: _finitePos(meta.askingRawMinEok) ?? askMin,
        askingRawMaxEok: _finitePos(meta.askingRawMaxEok) ?? askMax,
        askingAdjusted: meta.askingAdjusted === true,
        askingAreaVerified: meta.askingAreaVerified === true,
        usedPreviousReal: meta.usedPreviousReal === true,
        usedPreviousAsking: meta.usedPreviousAsking === true,
        sourceType: meta.sourceType || (recentDeals.length > 0 ? "molit" : "none"),
        fetchedAt: meta.fetchedAt || (payload && payload.updatedAt) || "",
        jeonseAreaMatched:
          typeof meta.jeonseAreaMatched === "boolean"
            ? meta.jeonseAreaMatched
            : typeof meta.rentAreaMatched === "boolean"
            ? meta.rentAreaMatched
            : null,
        jeonseAreaM2: _finitePos(meta.jeonseAreaM2),
        jeonseSourceType:
          meta.jeonseSourceType ||
          meta.rentSourceType ||
          (realJeonseCount > 0 ? "molit_web_rent" : "none"),
        usedPreviousJeonse: meta.usedPreviousJeonse === true || meta.usedPreviousRent === true,
        jeonseFetchedAt: meta.jeonseFetchedAt || meta.rentFetchedAt || "",
        jeonseRatioComparable:
          typeof meta.jeonseRatioComparable === "boolean" ? meta.jeonseRatioComparable : null,
        molitCodeResolved: meta.molitCodeResolved === true,
      },
    };
  });

  return { apartments: merged, hasPrevCachedItems };
}

function getDisplayPriceAnalytics(apt) {
  if (!apt || !apt.priceAnalytics) return null;
  const pa = apt.priceAnalytics;
  const meta = apt.priceMeta || {};
  const areaComparable =
    meta.analyticsComparable !== null
      ? meta.analyticsComparable
      : pa.analyticsComparable !== null
      ? pa.analyticsComparable
      : true;
  const windowComplete = meta.tradeWindowComplete !== false;
  const comparable =
    Boolean(areaComparable) &&
    windowComplete &&
    meta.dealAreaMatched !== false &&
    !meta.usedPreviousReal;
  return {
    ...pa,
    comparable,
    areaComparable: Boolean(areaComparable),
    areaM2: meta.analyticsAreaM2 ?? pa.analyticsAreaM2 ?? null,
    asOf: meta.analyticsAsOf || "",
    windowComplete,
    showNewHighBadge: Boolean(comparable && pa.isNewHigh1y && pa.dealCount1y >= 2),
    displayVsPeakPct: comparable ? pa.vsPeakPct : null,
    displayLatestDeltaEok: comparable ? pa.latestDeltaEok : null,
    displayLatestDeltaPct: comparable ? pa.latestDeltaPct : null,
  };
}

function getJeonseRatioDisplay(apt) {
  if (!apt || apt.jeonseRatioPct === null || !apt.jeonseRatioSource) {
    return {
      ratioPct: null,
      source: null,
      sourceLabel: "",
      shortTag: "",
      isRealTrade: false,
      note: "",
    };
  }
  if (apt.jeonseRatioSource === "molit_rent") {
    const meta = apt.priceMeta || {};
    const jArea = meta.jeonseAreaM2 ?? (meta.jeonseAreaMatched === true ? meta.analyticsAreaM2 : null);
    const areaNote =
      meta.jeonseAreaMatched === false
        ? "면적 혼재 · 참고"
        : jArea
        ? `전용 ${jArea}㎡ · 갱신 포함`
        : "국토부 순수 전세 기준 · 갱신 포함";
    return {
      ratioPct: apt.jeonseRatioPct,
      source: "molit_rent",
      sourceLabel: "국토부 전세 실거래 기준",
      shortTag: "실거래",
      isRealTrade: true,
      note: areaNote,
    };
  }
  return {
    ratioPct: apt.jeonseRatioPct,
    source: "naver_asking",
    sourceLabel: "네이버 전세 호가 참고",
    shortTag: "호가참고",
    isRealTrade: false,
    note: "단지 전체 · 면적 미검증",
  };
}

function getActivePriceEok(apt, priceBasis) {
  if (!apt) return null;
  if (priceBasis === "REAL_LATEST") return apt.realPriceLatestEok;
  if (priceBasis === "ASKING_MIN") return apt.askingMinEok;
  return apt.realPriceAvgEok;
}

function getPriceBasisLabel(priceBasis) {
  if (priceBasis === "REAL_LATEST") return "직전 실거래";
  if (priceBasis === "ASKING_MIN") return "매매 최저호가";
  return "실거래 평균";
}

function calcFinanceInfo(apt, priceBasis, cashEok) {
  const activePrice = getActivePriceEok(apt, priceBasis);
  const cash = Number.isFinite(Number(cashEok)) ? Math.max(0, Number(cashEok)) : 1.5;
  const neededFund =
    activePrice !== null ? Number(Math.max(0, activePrice - cash).toFixed(2)) : null;

  return {
    activePrice,
    cashEok: cash,
    neededFund,
    spreadEok: apt.spreadEok,
    spreadPct: apt.spreadPct,
    jeonseGapEok: apt.jeonseGapEok,
    // Strictly comparable ONLY when area matched, asking not synthetic-adjusted, AND asking area verified
    spreadComparable:
      apt.spreadEok !== null &&
      apt.priceMeta.dealAreaMatched &&
      !apt.priceMeta.askingAdjusted &&
      apt.priceMeta.askingAreaVerified,
    // Reference-grade comparison (unverified asking area clearly flagged as 참고)
    spreadReferenceValid:
      apt.spreadEok !== null &&
      apt.priceMeta.dealAreaMatched &&
      !apt.priceMeta.askingAdjusted,
  };
}

/**
 * Dynamic 3-tone classification anchored on fixed objective thresholds (never fluctuates on map pan).
 * Returns: "low" | "mid" | "high" | "none"
 */
function getMarkerTone(apt, commute, metric) {
  if (metric === "COMMUTE") {
    const m = commute ? commute.totalCommuteMin : null;
    if (m === null) return "none";
    if (m <= 15) return "low";
    if (m <= 25) return "mid";
    return "high";
  }

  if (metric === "SPREAD") {
    if (apt.spreadPct === null || !apt.priceMeta.dealAreaMatched || apt.priceMeta.askingAdjusted) {
      return "none";
    }
    if (apt.spreadPct <= -5) return "low";
    if (apt.spreadPct >= 5) return "high";
    return "mid";
  }

  const price = metric === "ASKING_MIN" ? apt.askingMinEok : apt.realPriceAvgEok;
  if (price === null) return "none";
  if (price < 6.0) return "low";
  if (price < 9.0) return "mid";
  return "high";
}

function getMarkerDisplayText(apt, commute, metric) {
  if (metric === "COMMUTE") {
    return commute && commute.totalCommuteMin !== null ? `${commute.totalCommuteMin}분` : "—";
  }
  if (metric === "SPREAD") {
    if (apt.spreadEok === null) return "—";
    return formatSpread(apt.spreadEok);
  }
  const price = metric === "ASKING_MIN" ? apt.askingMinEok : apt.realPriceAvgEok;
  return price !== null ? formatEok(price, 2) : "—";
}
