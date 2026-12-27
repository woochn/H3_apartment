// Price Merging (No Fake 5.5 Fallback), Objective Finance Math & Dynamic 3-Tone Classification
function hydrateApartmentsWithPrices(staticApartments, payload) {
  const priceMap = (payload && payload.apartments) || {};
  let hasPrevCachedItems = false;

  const merged = staticApartments.map((base) => {
    const p = priceMap[base.id] || {};
    const meta = p.priceMeta || {};

    const realAvg = typeof p.realPriceAvgEok === "number" && p.realPriceAvgEok > 0 ? p.realPriceAvgEok : null;
    const realLatest = typeof p.realPriceLatestEok === "number" && p.realPriceLatestEok > 0 ? p.realPriceLatestEok : null;
    const askMin = typeof p.askingMinEok === "number" && p.askingMinEok > 0 ? p.askingMinEok : null;
    const askMax = typeof p.askingMaxEok === "number" && p.askingMaxEok > 0 ? p.askingMaxEok : null;
    const leaseMin =
      typeof p.leaseMinEok === "number" && p.leaseMinEok > 0
        ? p.leaseMinEok
        : parseEokText(p.leaseMinText);

    const recentDeals = Array.isArray(p.recentDeals) ? p.recentDeals : [];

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

    if (meta.usedPreviousReal || meta.usedPreviousAsking) {
      hasPrevCachedItems = true;
    }

    const spreadEok =
      askMin !== null && realAvg !== null ? Number((askMin - realAvg).toFixed(2)) : null;
    const spreadPct =
      spreadEok !== null && realAvg > 0 ? Number(((spreadEok / realAvg) * 100).toFixed(1)) : null;

    const jeonseGapEok =
      askMin !== null && leaseMin !== null
        ? Number((askMin - leaseMin).toFixed(2))
        : typeof p.gapMinEok === "number"
        ? p.gapMinEok
        : null;

    return {
      ...base,
      realPriceAvgEok: realAvg,
      realPriceLatestEok: realLatest,
      realPriceLatestText: p.realPriceLatestText || (realLatest ? formatEokCompact(realLatest) : "최근 거래 없음"),
      realPriceRangeText: p.realPriceRangeText || "-",
      totalDealsYear: Number(p.totalDealsYear || 0),
      recentDeals,
      askingMinEok: askMin,
      askingMaxEok: askMax,
      askingPriceText: p.askingPriceText || (askMin ? `최저 ${formatEokCompact(askMin)}` : "매물 없음"),
      dealArticleCount: Number(p.dealArticleCount || 0),
      leaseMinEok: leaseMin,
      leaseMinText: p.leaseMinText || (leaseMin ? formatEokCompact(leaseMin) : "-"),
      leaseArticleCount: Number(p.leaseArticleCount || 0),
      spreadEok,
      spreadPct,
      jeonseGapEok,
      priceMeta: {
        dealAreaMatched,
        dealSampleCount: recentDeals.length,
        askingRawMinEok: meta.askingRawMinEok ?? askMin,
        askingRawMaxEok: meta.askingRawMaxEok ?? askMax,
        askingAdjusted: Boolean(meta.askingAdjusted),
        askingAreaVerified: Boolean(meta.askingAreaVerified),
        usedPreviousReal: Boolean(meta.usedPreviousReal),
        usedPreviousAsking: Boolean(meta.usedPreviousAsking),
        sourceType: meta.sourceType || (recentDeals.length > 0 ? "molit" : "none"),
        fetchedAt: meta.fetchedAt || (payload && payload.updatedAt) || "",
      },
    };
  });

  return { apartments: merged, hasPrevCachedItems };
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
