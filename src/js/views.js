// UI View Renderers: Living Areas, Compact 2-Group Rows, Slide-Over Detail, Comparison Table, Popovers, Autocomplete
const SVG_HEART_OUTLINE =
  '<svg class="icon" viewBox="0 0 20 20" fill="none"><path d="M10 16.5s-6.2-3.9-6.2-8.4A3.6 3.6 0 0 1 10 5.5a3.6 3.6 0 0 1 6.2 2.6c0 4.5-6.2 8.4-6.2 8.4Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
const SVG_HEART_FILLED =
  '<svg class="icon" viewBox="0 0 20 20" fill="currentColor"><path d="M10 16.8s-6.5-4.1-6.5-8.7A3.9 3.9 0 0 1 10 5.3a3.9 3.9 0 0 1 6.5 2.8c0 4.6-6.5 8.7-6.5 8.7Z"/></svg>';
const SVG_COMPARE =
  '<svg class="icon" viewBox="0 0 20 20" fill="none"><path d="M4 5h12M7 5v10M13 5v10M4 15h6M10 15h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

function renderAreaChips(containerEl, areas, state, evaluated) {
  if (!containerEl) return;
  const selected = new Set(state.filters.areas);
  // Keep selected living areas surfaced right after "전체"
  const sortedAreas = areas.slice().sort((a, b) => {
    const sa = selected.has(a.id) ? 0 : 1;
    const sb = selected.has(b.id) ? 0 : 1;
    return sa - sb || a.order - b.order;
  });

  const allActive = selected.size === 0;
  let html = `<button type="button" class="area-chip ${allActive ? "active" : ""}" data-area-id="ALL">전체 <span class="chip-cnt">${evaluated.totalAllAreas}</span></button>`;
  for (const ar of sortedAreas) {
    const cnt = evaluated.areaCounts.get(ar.id) || 0;
    const isAct = selected.has(ar.id);
    html += `<button type="button" class="area-chip ${isAct ? "active" : ""}" data-area-id="${escHtml(ar.id)}">${escHtml(ar.label)} <span class="chip-cnt">${cnt}</span></button>`;
  }
  containerEl.innerHTML = html;
}

function renderActiveFiltersBar(containerEl, chips) {
  if (!containerEl) return;
  if (!chips || chips.length === 0) {
    containerEl.classList.add("hidden");
    containerEl.innerHTML = "";
    return;
  }
  containerEl.classList.remove("hidden");
  const maxVisible = 6;
  const shown = chips.slice(0, maxVisible);
  const extra = chips.length - shown.length;

  let html = shown
    .map(
      (c) =>
        `<span class="active-chip">${escHtml(c.label)}<button type="button" data-remove-chip="${escHtml(c.key)}" aria-label="${escHtml(c.label)} 해제">×</button></span>`
    )
    .join("");
  if (extra > 0) {
    html += `<span class="active-chip" style="background:var(--bg-muted);border-color:var(--border-strong);color:var(--text-secondary);">외 ${extra}개</span>`;
  }
  html += `<button type="button" class="active-chip-reset" data-action="reset-filters">초기화</button>`;
  containerEl.innerHTML = html;
}

function buildCompactRowInnerHtml(apt, commute, fin, state, effectiveBasis) {
  const isFav = state.favorites.has(apt.id);
  const isComp = state.compareIds.includes(apt.id);
  const basis = effectiveBasis || state.filters.priceBasis;
  const priceText = fin.activePrice !== null ? formatEok(fin.activePrice, 2) : "미확인";
  const priceMissingCls = fin.activePrice === null ? "is-missing" : "";

  const commuteText =
    commute && commute.totalCommuteMin !== null
      ? `${commute.totalCommuteMin}분`
      : commute && commute.shiftOnlyAvailable
      ? "교대조"
      : "—";
  const commuteCls = commute && commute.totalCommuteMin === null ? "is-none" : "";

  const areaLabel = getShortAreaLabel(apt.primaryArea);
  const shortSize = (apt.sizeText || "").replace(/\s*\(전용\s*([^)]+)\)/, " · $1");
  const parkingTxt = apt.parking != null ? `주차 ${apt.parking.toFixed(2)}대` : "주차 -";
  const parkingCls = apt.parking != null && apt.parking < 0.9 ? "parking-warn" : "";

  // Secondary price line: uses EFFECTIVE basis (so "호가 7억 이하" shows 실거래 below, never duplicate 호가!)
  let marketHtml = "";
  if (basis === "ASKING_MIN") {
    marketHtml += `<span>실거래 ${apt.realPriceAvgEok !== null ? formatEok(apt.realPriceAvgEok, 2) : "—"}</span>`;
  } else {
    marketHtml += `<span>호가 ${apt.askingMinEok !== null ? formatEok(apt.askingMinEok, 2) : "—"}</span>`;
  }
  if (fin.spreadEok !== null) {
    const spreadCls = fin.spreadEok < 0 ? "is-lower" : "is-higher";
    const refTag = !fin.spreadComparable ? ' <span class="row-note-pill" title="호가 면적 미검증 또는 보정값 참고">참고</span>' : "";
    marketHtml += `<span class="spread-tag ${spreadCls}">${formatSpread(fin.spreadEok)}</span>${refTag}`;
  } else if (!apt.priceMeta.dealAreaMatched) {
    marketHtml += `<span class="row-note-pill">면적 참고</span>`;
  }

  const ds = commute && commute.displayStop;
  const routeHtml = ds
    ? `<span class="route-inline"><span class="route-dot" style="background:${ds.routeColor}"></span>${escHtml(ds.routeId)} · 도보 ${ds.walkMin}분</span>`
    : `<span class="route-inline">셔틀 없음</span>`;

  return `
    <div class="apt-row-top">
      <h3 class="apt-row-name">${escHtml(apt.name)}</h3>
      <span class="apt-row-price numeric ${priceMissingCls}">${escHtml(priceText)}</span>
      <span class="apt-row-commute numeric ${commuteCls}">${escHtml(commuteText)}</span>
    </div>
    <div class="apt-row-meta">
      <span>${escHtml(areaLabel)}</span>
      <span class="meta-sep">·</span>
      <span>${escHtml(shortSize || "-")}</span>
      <span class="meta-sep">·</span>
      <span>${apt.year ? `${apt.year}년` : "-"}</span>
      <span class="meta-sep">·</span>
      <span class="${parkingCls}">${escHtml(parkingTxt)}</span>
    </div>
    <div class="apt-row-bottom">
      <div class="apt-row-market">
        ${marketHtml}
        <span class="meta-sep">·</span>
        ${routeHtml}
      </div>
      <div class="apt-row-actions">
        <button type="button" class="row-icon-btn ${isFav ? "is-fav" : ""}" data-row-fav="${escHtml(apt.id)}" title="${isFav ? "찜 해제" : "관심 단지 찜"}" aria-label="${escHtml(apt.name)} 찜">
          ${isFav ? SVG_HEART_FILLED : SVG_HEART_OUTLINE}
        </button>
        <button type="button" class="row-icon-btn ${isComp ? "is-comp" : ""}" data-row-comp="${escHtml(apt.id)}" title="${isComp ? "비교함에서 제거" : "비교함에 담기"}" aria-label="${escHtml(apt.name)} 비교">
          ${SVG_COMPARE}
        </button>
      </div>
    </div>
  `;
}

// Keyed list renderer (reuses row DOM elements so fav/compare toggles touch only 1 row!)
const _rowElementCache = new Map();

function buildRowSig(apt, commute, fin, state, effectiveBasis) {
  const isFav = state.favorites.has(apt.id);
  const isComp = state.compareIds.includes(apt.id);
  return `${state.dataStatus.updatedAt}|${effectiveBasis}|${fin.activePrice}|${apt.realPriceAvgEok}|${apt.askingMinEok}|${fin.spreadEok}|${commute?.totalCommuteMin}|${commute?.displayStop?.routeId}|${commute?.displayStop?.walkMin}|${isFav}|${isComp}`;
}

function renderCompactList(containerEl, evaluated, state, relaxSuggestions) {
  if (!containerEl) return;
  const list = evaluated.filtered;
  const effectiveBasis = evaluated.effectiveFilters.priceBasis;
  const parseWarning = evaluated.parsedQuery?.parseWarning || "";

  if (list.length === 0) {
    const relaxHtml = (relaxSuggestions || [])
      .map(
        (s) =>
          `<button type="button" class="relax-btn" data-relax-key="${escHtml(s.key)}"><span>${escHtml(s.label)}</span><strong class="numeric" style="color:var(--accent-hover)">${s.count}개</strong></button>`
      )
      .join("");

    containerEl.innerHTML = `
      <div class="empty-state">
        <h3>${parseWarning ? "검색 조건 형식을 확인해 주세요" : "조건에 맞는 단지가 없습니다"}</h3>
        <p>${parseWarning ? escHtml(parseWarning) : "병목 조건을 하나씩 완화해 후보를 바로 확인해 보세요."}</p>
        ${relaxHtml ? `<div class="relax-list">${relaxHtml}</div>` : ""}
        <button type="button" class="btn-primary btn-sm" data-action="reset-filters">전체 조건 초기화</button>
      </div>
    `;
    return;
  }

  if (containerEl.querySelector(".empty-state")) {
    containerEl.innerHTML = "";
  }

  const frag = document.createDocumentFragment();
  for (const apt of list) {
    const commute = evaluated.commuteById.get(apt.id);
    const fin = evaluated.financeById.get(apt.id);
    const isSel = state.selection.apartmentId === apt.id;
    const sig = buildRowSig(apt, commute, fin, state, effectiveBasis);

    let el = _rowElementCache.get(apt.id);
    if (!el) {
      el = document.createElement("div");
      el.className = "apt-row";
      el.setAttribute("role", "listitem");
      el.dataset.aptId = apt.id;
      el.innerHTML = buildCompactRowInnerHtml(apt, commute, fin, state, effectiveBasis);
      el.dataset.sig = sig;
      _rowElementCache.set(apt.id, el);
    } else if (el.dataset.sig !== sig) {
      el.innerHTML = buildCompactRowInnerHtml(apt, commute, fin, state, effectiveBasis);
      el.dataset.sig = sig;
    }

    el.classList.toggle("is-selected", isSel);
    frag.appendChild(el);
  }
  containerEl.replaceChildren(frag);
}

function patchSingleRow(apt, commute, fin, state, effectiveBasis) {
  const el = _rowElementCache.get(apt.id);
  if (!el) return;
  el.innerHTML = buildCompactRowInnerHtml(apt, commute, fin, state, effectiveBasis);
  el.dataset.sig = buildRowSig(apt, commute, fin, state, effectiveBasis);
  el.classList.toggle("is-selected", state.selection.apartmentId === apt.id);
}

function buildSparklineSvg(deals) {
  if (!deals || deals.length === 0) {
    return `<div class="info-box">저장된 최근 실거래 이력이 없습니다.</div>`;
  }
  const ordered = deals.slice().reverse(); // oldest -> newest
  if (ordered.length === 1) {
    const d = ordered[0];
    return `<div class="info-box">단일 거래 기록: <strong>${escHtml(d.priceText)}</strong> (${escHtml(d.date)} · ${escHtml(d.areaM2)}㎡ · ${escHtml(d.floor)}층)</div>`;
  }

  const prices = ordered.map((d) => d.priceEok);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const pad = Math.max(0.15, (maxP - minP) * 0.25);
  const lo = Math.max(0, minP - pad);
  const hi = maxP + pad;
  const W = 340;
  const H = 88;
  const left = 38;
  const right = 18;
  const top = 14;
  const bottom = 22;

  const xAt = (i) =>
    ordered.length === 1
      ? (left + W - right) / 2
      : left + (i / (ordered.length - 1)) * (W - left - right);
  const yAt = (val) => top + ((hi - val) / Math.max(0.01, hi - lo)) * (H - top - bottom);

  const pts = ordered.map((d, i) => ({
    x: xAt(i),
    y: yAt(d.priceEok),
    label: d.date.slice(5).replace(".", "/"),
    price: d.priceText,
  }));

  const poly = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const gridMidY = ((top + H - bottom) / 2).toFixed(1);

  return `
    <svg class="sparkline-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 실거래 가격 추이">
      <line x1="${left}" y1="${top}" x2="${W - right}" y2="${top}" stroke="#E2E7EF" stroke-dasharray="3,3" />
      <line x1="${left}" y1="${gridMidY}" x2="${W - right}" y2="${gridMidY}" stroke="#E2E7EF" stroke-dasharray="3,3" />
      <line x1="${left}" y1="${H - bottom}" x2="${W - right}" y2="${H - bottom}" stroke="#CBD5E1" />
      <text x="2" y="${top + 4}" font-size="10" fill="#66768C">${hi.toFixed(1)}억</text>
      <text x="2" y="${H - bottom}" font-size="10" fill="#66768C">${lo.toFixed(1)}억</text>
      ${ordered.length >= 2 ? `<polyline fill="none" stroke="#2563EB" stroke-width="2.2" stroke-linejoin="round" points="${poly}" />` : ""}
      ${pts
        .map(
          (p, i) => `
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${i === pts.length - 1 ? 4.5 : 3.5}" fill="${i === pts.length - 1 ? "#1D4ED8" : "#FFFFFF"}" stroke="#2563EB" stroke-width="2" />
          <text x="${p.x.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="9.5" fill="#526175">${escHtml(p.label)}</text>
        `
        )
        .join("")}
    </svg>
  `;
}

function buildSpreadBarHtml(apt, fin) {
  if (apt.realPriceAvgEok === null || apt.askingMinEok === null) {
    return "";
  }
  const minV = Math.min(apt.realPriceAvgEok, apt.askingMinEok);
  const maxV = Math.max(apt.realPriceAvgEok, apt.askingMinEok);
  const scaleLo = Math.max(0, minV - 0.5);
  const scaleHi = maxV + 0.5;
  const pct = (v) => (((v - scaleLo) / Math.max(0.1, scaleHi - scaleLo)) * 100).toFixed(1);
  const pReal = Number(pct(apt.realPriceAvgEok));
  const pAsk = Number(pct(apt.askingMinEok));
  const left = Math.min(pReal, pAsk);
  const width = Math.max(2, Math.abs(pAsk - pReal));
  const barColor = fin.spreadEok < 0 ? "#185E57" : "#475569";

  return `
    <div class="viz-box">
      <div class="viz-title">
        <span>실거래 평균 vs 매매 최저호가</span>
        <span class="numeric" style="color:${barColor}">${formatSpread(fin.spreadEok)} (${fin.spreadPct > 0 ? "+" : ""}${fin.spreadPct}%)</span>
      </div>
      <div style="position:relative;height:28px;margin:4px 0;">
        <div style="position:absolute;top:13px;left:0;right:0;height:4px;background:#E2E7EF;border-radius:99px;"></div>
        <div style="position:absolute;top:12px;left:${left}%;width:${width}%;height:6px;background:${barColor};border-radius:99px;"></div>
        <div style="position:absolute;top:8px;left:calc(${pReal}% - 6px);width:12px;height:12px;border-radius:50%;background:#2563EB;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,0.3);" title="실거래 평균"></div>
        <div style="position:absolute;top:8px;left:calc(${pAsk}% - 6px);width:12px;height:12px;border-radius:50%;background:${barColor};border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,0.3);" title="매매 최저호가"></div>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:12px;color:#4B5B70;" class="numeric">
        <span>실거래 평균 <strong style="color:#2563EB">${formatEok(apt.realPriceAvgEok)}</strong></span>
        <span>최저호가 <strong>${formatEok(apt.askingMinEok)}</strong></span>
      </div>
    </div>
  `;
}

function renderDetailPane(containerEl, apt, evaluated, state) {
  if (!containerEl || !apt) return;
  const commute = evaluated.commuteById.get(apt.id);
  const fin = evaluated.financeById.get(apt.id);
  const effectiveBasis = evaluated.effectiveFilters.priceBasis;
  const list = evaluated.filtered;
  const idx = list.findIndex((a) => a.id === apt.id);
  const total = list.length;
  const isHiddenByFilter = idx === -1;
  const isFav = state.favorites.has(apt.id);
  const isComp = state.compareIds.includes(apt.id);
  const tab = state.activeDetailTab || "price";
  const landUrl = getNaverLandUrl(apt);
  const mapUrl = getNaverMapUrl(apt.dong, apt.name);

  let tabContent = "";

  if (tab === "price") {
    const warnings = [];
    if (!apt.priceMeta.dealAreaMatched) {
      warnings.push(`최근 실거래 이력에 대상 면적(${apt.areaMin}~${apt.areaMax}㎡) 외 거래가 포함되어 있습니다.`);
    }
    if (apt.priceMeta.askingAdjusted) {
      warnings.push(
        `단지 최저호가가 평형 편차 보정값입니다 (원본 최저 ${formatEok(apt.priceMeta.askingRawMinEok)}).`
      );
    }
    if (apt.priceMeta.usedPreviousReal || apt.priceMeta.usedPreviousAsking) {
      warnings.push("일부 가격 항목은 직전 정상 수집 스냅샷 값을 유지 중입니다.");
    }

    const dealRows = (apt.recentDeals || [])
      .map(
        (d) => `
        <tr>
          <td class="numeric">${escHtml(d.date)}</td>
          <td class="numeric">${escHtml(d.areaM2)}㎡</td>
          <td class="numeric">${escHtml(d.floor)}층</td>
          <td class="numeric"><strong>${escHtml(d.priceText)}</strong></td>
        </tr>
      `
      )
      .join("");

    tabContent = `
      ${warnings.length > 0 ? `<div class="notice-box">${warnings.map(escHtml).join("<br/>")}</div>` : ""}
      ${buildSpreadBarHtml(apt, fin)}
      <div class="kv-card">
        <div class="kv-row"><span class="kv-key">최근 5건 평균 실거래</span><span class="kv-val numeric">${apt.realPriceAvgEok !== null ? `${formatEok(apt.realPriceAvgEok)} (${formatKoreanWonDetail(apt.realPriceAvgEok)})` : "가격 미확인"}</span></div>
        <div class="kv-row"><span class="kv-key">직전 실거래</span><span class="kv-val numeric">${escHtml(apt.realPriceLatestText)}</span></div>
        <div class="kv-row"><span class="kv-key">최근 거래 범위</span><span class="kv-val numeric">${escHtml(apt.realPriceRangeText)} · 연간 ${apt.totalDealsYear}건</span></div>
        <div class="kv-row"><span class="kv-key">네이버 매매 호가</span><span class="kv-val numeric">${escHtml(apt.askingPriceText)} (${apt.dealArticleCount}건)</span></div>
      </div>
      <div class="viz-box">
        <div class="viz-title">
          <span>최근 실거래 이력 (${(apt.recentDeals || []).length}건)</span>
          <span style="font-size:11px;font-weight:500;color:var(--text-muted);">최대 5건 기준</span>
        </div>
        ${buildSparklineSvg(apt.recentDeals)}
        ${
          dealRows
            ? `<table class="deals-table" style="margin-top:8px;">
                <thead><tr><th>계약일</th><th>전용</th><th>층</th><th class="numeric">실거래가</th></tr></thead>
                <tbody>${dealRows}</tbody>
              </table>`
            : ""
        }
      </div>
    `;
  } else if (tab === "commute") {
    const best = commute && commute.best;
    const ds = commute && commute.displayStop;
    const walkPct = best ? Math.round((best.walkMin / Math.max(1, best.totalMin)) * 100) : 0;
    const dep = best && best.recommendedDeparture;

    const optionsHtml = (commute ? commute.options : [])
      .map((opt) => {
        const badge = opt.shiftOnly ? "교대조 전용" : opt.hasShift ? "정규+교대" : "정규";
        const depTxt = opt.recommendedDeparture
          ? `${opt.recommendedDeparture.boardTime} 탑승 → H3 ${opt.recommendedDeparture.arriveTime}`
          : opt.earlyAlternative
          ? `선택 도착 창 이전 배차만 존재 (${opt.earlyAlternative.boardTime} 탑승 → H3 ${opt.earlyAlternative.arriveTime})`
          : "선택 시간대 배차 없음";
        return `
          <div class="route-row" style="--route-c:${opt.routeColor}">
            <div class="route-row-info">
              <div class="route-row-title">
                <span class="route-id-pill">${escHtml(opt.routeId)}</span>
                <span>${escHtml(opt.routeName.replace(/^\([^)]+\)\s*/, ""))}</span>
                <span class="ac-badge">${badge}</span>
              </div>
              <div class="route-row-sub">${escHtml(opt.stopName)} · 직선 ${opt.dist}m (예상 도보 ${opt.walkMin}분 + 셔틀 ${opt.busMinToH3}분 = 총 ${opt.totalMin}분)</div>
              <div class="route-row-sub" style="color:var(--text-secondary);font-weight:600;">${escHtml(depTxt)}</div>
              ${opt.multiOriginNote ? `<div class="route-row-sub" style="color:var(--warn-text);">${escHtml(opt.multiOriginNote)}</div>` : ""}
            </div>
            <div class="route-row-actions">
              <button type="button" class="mini-action-btn" data-detail-route-focus="${escHtml(opt.routeId)}">강조</button>
              <button type="button" class="mini-action-btn" data-detail-route-tt="${escHtml(opt.routeId)}">시간표</button>
            </div>
          </div>
        `;
      })
      .join("");

    tabContent = `
      ${
        best
          ? `<div class="timeline-card">
              <div style="display:flex;justify-content:space-between;align-items:baseline;">
                <strong style="font-size:14px;">H3 예상 출근 약 ${best.totalMin}분</strong>
                <span style="font-size:12px;color:var(--text-secondary);">예상 도보 ${best.walkMin}분 + 셔틀 ${best.busMinToH3}분</span>
              </div>
              <div class="commute-bar-track" aria-hidden="true">
                <div class="commute-seg-walk" style="width:${walkPct}%"></div>
                <div class="commute-seg-bus" style="width:${100 - walkPct}%"></div>
              </div>
              ${
                dep
                  ? `<div class="timeline-steps">
                      <div class="timeline-step"><div class="timeline-step-label">집 출발 예상</div><div class="timeline-step-time numeric">${escHtml(dep.leaveTime)}</div></div>
                      <div class="timeline-step"><div class="timeline-step-label">정류장 탑승</div><div class="timeline-step-time numeric">${escHtml(dep.boardTime)}</div></div>
                      <div class="timeline-step"><div class="timeline-step-label">H3 도착</div><div class="timeline-step-time numeric" style="color:var(--accent-hover)">${escHtml(dep.arriveTime)}</div></div>
                    </div>`
                  : ""
              }
              <div style="margin-top:8px;font-size:11.5px;color:var(--text-secondary);">
                ${escHtml(best.routeId)} · ${escHtml(best.stopName)} (직선거리 ${best.dist}m · 승차 여유 ${state.walkBufferMin}분 반영 · 실제 보행경로와 다를 수 있음)
              </div>
            </div>`
          : `<div class="notice-box">${
              commute && commute.shiftOnlyAvailable
                ? "현재 조건에서는 정규 배차가 없고 교대조 셔틀만 연결됩니다. 상단 [출근·정류장] 필터에서 교대조 포함을 선택해 확인하세요."
                : "현재 선택한 노선/거리/도착시각 조건에 맞는 탑승 배차가 없습니다."
            }</div>`
      }
      <div class="detail-section">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong style="font-size:13px;">이용 가능 셔틀 경로 (${commute ? commute.options.length : 0}개)</strong>
          <button type="button" class="btn-secondary btn-sm" data-open-tt="${escHtml(ds ? ds.routeId : "")}">전체 시간표</button>
        </div>
        ${optionsHtml || '<div class="info-box">연결된 활성 노선이 없습니다.</div>'}
      </div>
    `;
  } else if (tab === "finance") {
    tabContent = `
      <div class="viz-box">
        <label class="field-block">
          <span class="field-label">내 보유 현금 설정 (억)</span>
          <div class="input-unit-wrap">
            <input type="number" id="detailCashInput" class="numeric" step="0.5" min="0" max="30" value="${escHtml(state.cashEok)}" />
            <span>억원</span>
          </div>
          <span class="field-help">선택한 가격 기준(${escHtml(getPriceBasisLabel(effectiveBasis))})에서 보유 현금을 뺀 단순 차액입니다. 실제 대출 한도·취득세·중개보수는 별도입니다.</span>
        </label>
      </div>
      <div class="kv-card" id="detailFinanceKv">
        <div class="kv-row"><span class="kv-key">기준 가격 (${escHtml(getPriceBasisLabel(effectiveBasis))})</span><span class="kv-val numeric">${fin.activePrice !== null ? formatKoreanWonDetail(fin.activePrice) : "가격 미확인"}</span></div>
        <div class="kv-row"><span class="kv-key">보유 현금</span><span class="kv-val numeric">${formatKoreanWonDetail(state.cashEok)}</span></div>
        <div class="kv-row"><span class="kv-key">예상 추가 필요자금</span><span class="kv-val numeric" style="color:var(--accent-hover)">${fin.neededFund !== null ? (fin.neededFund <= 0 ? "보유 현금 범위 내" : formatKoreanWonDetail(fin.neededFund)) : "계산 불가"}</span></div>
      </div>
      <div class="kv-card">
        <div class="kv-row"><span class="kv-key">단지 최저 매매호가</span><span class="kv-val numeric">${apt.askingMinEok !== null ? formatEok(apt.askingMinEok) : "매물 없음"} (${apt.dealArticleCount}건)</span></div>
        <div class="kv-row"><span class="kv-key">단지 최저 전세호가</span><span class="kv-val numeric">${apt.leaseMinEok !== null ? formatEok(apt.leaseMinEok) : "매물 없음"} (${apt.leaseArticleCount}건)</span></div>
        <div class="kv-row"><span class="kv-key">매매·전세 단순 차액</span><span class="kv-val numeric">${fin.jeonseGapEok !== null ? formatEok(fin.jeonseGapEok) : "—"}</span></div>
      </div>
      <div class="info-box">전세·매매 최저호가는 단지 전체 기준이므로 동일 평형·동일 동호수 매물 차액이 아닐 수 있습니다 (동일 면적 여부 미확인).</div>
    `;
  } else {
    tabContent = `
      <div class="kv-card">
        <div class="kv-row"><span class="kv-key">법정동 주소</span><span class="kv-val">${escHtml(apt.dong)}</span></div>
        <div class="kv-row"><span class="kv-key">생활권</span><span class="kv-val">${escHtml(getShortAreaLabel(apt.primaryArea))}${apt.secondaryAreas.length ? ` (${apt.secondaryAreas.map(getShortAreaLabel).join(", ")})` : ""}</span></div>
        <div class="kv-row"><span class="kv-key">대상 평형</span><span class="kv-val">${escHtml(apt.sizeText)}</span></div>
        <div class="kv-row"><span class="kv-key">준공 연도</span><span class="kv-val numeric">${apt.year ? `${apt.year}년` : "-"}</span></div>
        <div class="kv-row"><span class="kv-key">총 세대수</span><span class="kv-val numeric">${apt.households ? `${apt.households.toLocaleString("ko-KR")}세대` : "-"}</span></div>
        <div class="kv-row"><span class="kv-key">세대당 주차</span><span class="kv-val numeric ${apt.parking != null && apt.parking < 0.9 ? "parking-warn" : ""}">${apt.parking != null ? `${apt.parking.toFixed(2)}대` : "-"}</span></div>
        <div class="kv-row"><span class="kv-key">지하철 언급</span><span class="kv-val">${escHtml(apt.subwayText || "-")}</span></div>
      </div>
      ${apt.comment ? `<div class="info-box"><strong>단지 메모</strong><div style="margin-top:4px;color:var(--text-primary);">${escHtml(apt.comment)}</div></div>` : ""}
    `;
  }

  containerEl.innerHTML = `
    <div class="detail-nav">
      <button type="button" class="detail-back-btn" id="detailBackBtn">
        <svg class="icon-sm" viewBox="0 0 16 16" fill="none"><path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span>목록</span>
      </button>
      <div class="detail-step-group">
        <span>${isHiddenByFilter ? "필터 외 검색 단지" : `${total}개 중 ${idx + 1}번째`}</span>
        <button type="button" class="mini-action-btn" id="detailPrevBtn" ${isHiddenByFilter || idx <= 0 ? "disabled" : ""} title="이전 단지 (↑)">‹ 이전</button>
        <button type="button" class="mini-action-btn" id="detailNextBtn" ${isHiddenByFilter || idx >= total - 1 ? "disabled" : ""} title="다음 단지 (↓)">다음 ›</button>
      </div>
    </div>

    <div class="detail-scroll">
      ${
        isHiddenByFilter
          ? `<div class="notice-box" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <span>현재 적용된 조건에서 제외된 단지입니다.</span>
              <button type="button" class="mini-action-btn" data-action="reset-filters">조건 해제</button>
            </div>`
          : ""
      }
      <div class="detail-head-row">
        <div>
          <h2 class="detail-title">${escHtml(apt.name)}</h2>
          <p class="detail-subtitle">${escHtml(apt.dong)} · ${escHtml(apt.sizeText)} · ${apt.year || "-"}년 · ${apt.households ? `${apt.households}세대` : "-"}</p>
        </div>
        <div class="apt-row-actions">
          <button type="button" class="row-icon-btn ${isFav ? "is-fav" : ""}" data-row-fav="${escHtml(apt.id)}" title="찜하기 (F)">${isFav ? SVG_HEART_FILLED : SVG_HEART_OUTLINE}</button>
          <button type="button" class="row-icon-btn ${isComp ? "is-comp" : ""}" data-row-comp="${escHtml(apt.id)}" title="비교함에 담기 (C)">${SVG_COMPARE}</button>
        </div>
      </div>

      <div class="detail-kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">${escHtml(getPriceBasisLabel(effectiveBasis))}</div>
          <div class="kpi-value numeric">${fin.activePrice !== null ? formatEok(fin.activePrice) : "미확인"}</div>
          <div class="kpi-sub numeric">${effectiveBasis === "ASKING_MIN" ? `실거래 평균 ${apt.realPriceAvgEok !== null ? formatEok(apt.realPriceAvgEok) : "—"}` : `호가 ${apt.askingMinEok !== null ? formatEok(apt.askingMinEok) : "—"}`} ${fin.spreadEok !== null ? `(${formatSpread(fin.spreadEok)})` : ""}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">H3 예상 출근</div>
          <div class="kpi-value numeric" style="color:var(--accent-hover)">${commute && commute.totalCommuteMin !== null ? `약 ${commute.totalCommuteMin}분` : "정규 없음"}</div>
          <div class="kpi-sub">${commute && commute.displayStop ? `${escHtml(commute.displayStop.routeId)} · 도보 ${commute.displayStop.walkMin}분 (${commute.displayStop.dist}m)` : "연결 셔틀 없음"}</div>
        </div>
      </div>

      <div class="detail-tabs" role="tablist">
        <button type="button" class="detail-tab-btn ${tab === "price" ? "active" : ""}" data-detail-tab="price">가격·실거래</button>
        <button type="button" class="detail-tab-btn ${tab === "commute" ? "active" : ""}" data-detail-tab="commute">출근·셔틀</button>
        <button type="button" class="detail-tab-btn ${tab === "finance" ? "active" : ""}" data-detail-tab="finance">자금·전세</button>
        <button type="button" class="detail-tab-btn ${tab === "info" ? "active" : ""}" data-detail-tab="info">단지정보</button>
      </div>

      <div class="detail-section">${tabContent}</div>
    </div>

    <div class="detail-footer">
      <div class="detail-footer-links">
        <a href="${escHtml(landUrl)}" target="_blank" rel="noopener noreferrer" class="btn-primary btn-sm">네이버 부동산 ↗</a>
        <a href="${escHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="btn-secondary btn-sm">네이버 지도 ↗</a>
        <button type="button" class="btn-secondary btn-sm" id="detailCopyUrlBtn" data-copy-url="${escHtml(landUrl)}">복사</button>
      </div>
      <div id="detailUrlFallbackWrap" class="hidden">
        <input type="text" readonly class="url-fallback-input" value="${escHtml(landUrl)}" onclick="this.select()" aria-label="네이버 부동산 링크 복사 입력창" />
      </div>
    </div>
  `;
}

function renderComparisonTable(containerEl, evaluated, state) {
  if (!containerEl) return;
  const list = evaluated.filtered;
  const cols = [
    { key: "NAME_ASC", label: "단지명", sticky: true },
    { key: "AREA_ASC", label: "생활권" },
    { key: "DEFAULT", label: "면적" },
    { key: "YEAR_DESC", label: "준공", numeric: true },
    { key: "REAL_AVG_ASC", label: "실거래 평균", numeric: true },
    { key: "ASKING_ASC", label: "최저 호가", numeric: true },
    { key: "SPREAD_ASC", label: "호가차", numeric: true },
    { key: "PARKING_DESC", label: "주차", numeric: true },
    { key: "WALK_ASC", label: "정류장 도보", numeric: true },
    { key: "DEFAULT", label: "최적 셔틀" },
    { key: "COMMUTE_ASC", label: "H3 출근", numeric: true },
    { key: "JEONSE_ASC", label: "최저 전세", numeric: true },
    { key: "FUND_ASC", label: `추가자금(현금${state.cashEok}억)`, numeric: true },
  ];

  if (list.length === 0) {
    containerEl.innerHTML = `<div class="empty-state"><h3>비교할 단지가 없습니다</h3><p>필터 조건을 완화해 주세요.</p></div>`;
    return;
  }

  const headHtml = cols
    .map((c) => {
      const active = state.sortKey === c.key && c.key !== "DEFAULT";
      const arrow = active ? (state.sortDir === "desc" ? " ↓" : " ↑") : "";
      return `<th class="${c.sticky ? "col-sticky" : ""} ${c.numeric ? "numeric" : ""}" data-table-sort="${c.key}">${escHtml(c.label)}${arrow}</th>`;
    })
    .join("");

  const rowsHtml = list
    .map((apt) => {
      const c = evaluated.commuteById.get(apt.id);
      const f = evaluated.financeById.get(apt.id);
      const ds = c && c.displayStop;
      return `
        <tr data-table-apt="${escHtml(apt.id)}">
          <td class="col-sticky"><strong>${escHtml(apt.name)}</strong></td>
          <td>${escHtml(getShortAreaLabel(apt.primaryArea))}</td>
          <td>${escHtml(apt.sizeText)}</td>
          <td class="numeric">${apt.year || "—"}</td>
          <td class="numeric"><strong>${apt.realPriceAvgEok !== null ? apt.realPriceAvgEok.toFixed(2) : "—"}</strong></td>
          <td class="numeric">${apt.askingMinEok !== null ? apt.askingMinEok.toFixed(2) : "—"}</td>
          <td class="numeric ${f.spreadEok !== null && f.spreadEok < 0 ? "spread-tag is-lower" : ""}">${f.spreadEok !== null ? formatSpread(f.spreadEok) : "—"}</td>
          <td class="numeric ${apt.parking != null && apt.parking < 0.9 ? "parking-warn" : ""}">${apt.parking != null ? `${apt.parking.toFixed(2)}대` : "—"}</td>
          <td class="numeric">${ds ? `${ds.walkMin}분 (${ds.dist}m)` : "—"}</td>
          <td>${ds ? `<span class="route-inline"><span class="route-dot" style="background:${ds.routeColor}"></span>${escHtml(ds.routeId)}</span>` : "—"}</td>
          <td class="numeric" style="color:var(--accent-hover);font-weight:700;">${c && c.totalCommuteMin !== null ? `${c.totalCommuteMin}분` : "정규 없음"}</td>
          <td class="numeric">${apt.leaseMinEok !== null ? apt.leaseMinEok.toFixed(2) : "—"}</td>
          <td class="numeric">${f.neededFund !== null ? (f.neededFund <= 0 ? "현금내" : f.neededFund.toFixed(2)) : "—"}</td>
        </tr>
      `;
    })
    .join("");

  containerEl.innerHTML = `
    <table class="compare-grid-table">
      <thead><tr>${headHtml}</tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
}

function renderCompareTray(trayEl, apartmentsById, state) {
  if (!trayEl) return;
  if (!state.compareIds || state.compareIds.length === 0) {
    trayEl.classList.add("hidden");
    trayEl.innerHTML = "";
    return;
  }
  trayEl.classList.remove("hidden");
  const chips = state.compareIds
    .map((id) => {
      const a = apartmentsById.get(id);
      if (!a) return "";
      return `<span class="tray-chip">${escHtml(a.name)}<button type="button" data-tray-remove="${escHtml(id)}" aria-label="${escHtml(a.name)} 제거">×</button></span>`;
    })
    .join("");
  trayEl.innerHTML = `
    <div class="tray-chips">
      <strong style="font-size:13px;white-space:nowrap;">비교함 ${state.compareIds.length}/4</strong>
      ${chips}
    </div>
    <div class="tray-actions">
      <button type="button" class="btn-secondary btn-sm" id="trayClearBtn">비우기</button>
      <button type="button" class="btn-primary btn-sm" id="trayOpenCompareBtn">스펙 비교하기</button>
    </div>
  `;
}

function renderAutocomplete(panelEl, acData, highlightIdx = -1) {
  if (!panelEl) return;
  if (!acData) {
    panelEl.classList.add("hidden");
    panelEl.innerHTML = "";
    return;
  }

  let html = "";
  let itemIdx = 0;

  if (acData.mode === "empty") {
    if (acData.recentSearches.length > 0) {
      html += `<div class="ac-group-title">최근 검색</div>`;
      html += `<div class="ac-chips-row">${acData.recentSearches
        .map((q) => `<button type="button" class="ac-suggest-chip" data-ac-query="${escHtml(q)}">${escHtml(q)}</button>`)
        .join("")}</div>`;
    }
    html += `<div class="ac-group-title">추천 검색 예시</div>`;
    html += `<div class="ac-chips-row">${acData.quickExamples
      .map((ex) => `<button type="button" class="ac-suggest-chip" data-ac-query="${escHtml(ex.query)}">${escHtml(ex.label)}</button>`)
      .join("")}</div>`;
    panelEl.innerHTML = html;
    panelEl.classList.remove("hidden");
    return;
  }

  if (acData.parseWarning) {
    html += `<div class="notice-box" style="margin:4px 6px;">${escHtml(acData.parseWarning)}</div>`;
  }

  // Ambiguous numeric suggestions ("7억" -> [7억 이하] [7억대] [7억 이상])
  if (acData.ambiguousSuggestions && acData.ambiguousSuggestions.length > 0) {
    html += `<div class="ac-group-title">조건으로 적용하기</div>`;
    html += `<div class="ac-chips-row">${acData.ambiguousSuggestions
      .map(
        (s, i) =>
          `<button type="button" class="ac-suggest-chip" data-ac-ambiguous="${i}">${escHtml(s.label)}</button>`
      )
      .join("")}</div>`;
  }

  // Living Areas + Separate Shuttle-Connected Adjacent Complexes
  if (acData.areas.length > 0) {
    html += `<div class="ac-group-title">소재 생활권</div>`;
    for (const ar of acData.areas) {
      const hl = itemIdx === highlightIdx ? "is-highlighted" : "";
      html += `<button type="button" class="ac-item ${hl}" data-ac-idx="${itemIdx++}" data-ac-type="area" data-ac-id="${escHtml(ar.id)}">
        <div class="ac-item-main"><span class="ac-item-title">${escHtml(ar.label)}</span><span class="ac-item-sub">${escHtml(ar.fullLabel)}</span></div>
        <div class="ac-item-right"><span class="ac-badge">${ar.count}개 후보</span></div>
      </button>`;
    }
  }

  if (acData.adjacentAreas.length > 0) {
    html += `<div class="ac-group-title">셔틀 연결 인접 단지</div>`;
    for (const adj of acData.adjacentAreas) {
      const hl = itemIdx === highlightIdx ? "is-highlighted" : "";
      html += `<button type="button" class="ac-item ${hl}" data-ac-idx="${itemIdx++}" data-ac-type="adjacent" data-ac-label="${escHtml(adj.areaLabel)}" data-ac-apt-ids="${escHtml(adj.aptIds.join(","))}">
        <div class="ac-item-main"><span class="ac-item-title">${escHtml(adj.areaLabel)} 노선 연결 인접 단지</span><span class="ac-item-sub">${escHtml(adj.sampleNames)} 등</span></div>
        <div class="ac-item-right"><span class="ac-badge">${adj.count}개</span></div>
      </button>`;
    }
  }

  if (acData.apartments.length > 0) {
    html += `<div class="ac-group-title">아파트 단지</div>`;
    for (const item of acData.apartments) {
      const a = item.apt;
      const hl = itemIdx === highlightIdx ? "is-highlighted" : "";
      html += `<button type="button" class="ac-item ${hl}" data-ac-idx="${itemIdx++}" data-ac-type="apartment" data-ac-id="${escHtml(a.id)}">
        <div class="ac-item-main">
          <span class="ac-item-title">${escHtml(a.name)}</span>
          <span class="ac-item-sub">${escHtml(a.dong)} · ${escHtml(a.sizeText)}</span>
        </div>
        <div class="ac-item-right numeric">
          ${item.hiddenByFilters ? '<span class="ac-badge hidden-flag">조건 외</span>' : ""}
          <span>${a.realPriceAvgEok !== null ? formatEok(a.realPriceAvgEok) : "미확인"}</span>
          ${item.commuteMin !== null ? `<span style="color:var(--accent-hover)">${item.commuteMin}분</span>` : ""}
        </div>
      </button>`;
    }
  }

  if (acData.routes.length > 0) {
    html += `<div class="ac-group-title">셔틀 노선</div>`;
    for (const r of acData.routes) {
      const hl = itemIdx === highlightIdx ? "is-highlighted" : "";
      html += `<button type="button" class="ac-item ${hl}" data-ac-idx="${itemIdx++}" data-ac-type="route" data-ac-id="${escHtml(r.id)}">
        <div class="ac-item-main">
          <span class="ac-item-title"><span class="route-id-pill" style="background:${r.color}">${escHtml(r.id)}</span> ${escHtml(r.name.replace(/^\([^)]+\)\s*/, ""))}</span>
          <span class="ac-item-sub">${escHtml(r.scheduleNote || r.desc)}</span>
        </div>
        <div class="ac-item-right"><span class="ac-badge">${escHtml(r.typeLabel)}</span></div>
      </button>`;
    }
  }

  if (acData.stops.length > 0) {
    html += `<div class="ac-group-title">정류장</div>`;
    for (const s of acData.stops) {
      const hl = itemIdx === highlightIdx ? "is-highlighted" : "";
      html += `<button type="button" class="ac-item ${hl}" data-ac-idx="${itemIdx++}" data-ac-type="stop" data-ac-id="${escHtml(s.routeId)}" data-ac-stop="${escHtml(s.stopKey)}" data-lat="${s.lat}" data-lng="${s.lng}">
        <div class="ac-item-main"><span class="ac-item-title">${escHtml(s.stopName)}</span><span class="ac-item-sub">${escHtml(s.routeId)} · ${escHtml(s.routeName)}</span></div>
      </button>`;
    }
  }

  if (acData.subways.length > 0) {
    html += `<div class="ac-group-title">지하철역</div>`;
    for (const sw of acData.subways) {
      const hl = itemIdx === highlightIdx ? "is-highlighted" : "";
      html += `<button type="button" class="ac-item ${hl}" data-ac-idx="${itemIdx++}" data-ac-type="subway" data-lat="${sw.station.lat}" data-lng="${sw.station.lng}" data-label="${escHtml(sw.station.name)}">
        <div class="ac-item-main"><span class="ac-item-title">${escHtml(sw.station.name)}</span><span class="ac-item-sub">역 위치로 지도 이동</span></div>
      </button>`;
    }
  }

  if (!html) {
    html = `<div style="padding:16px;text-align:center;font-size:13px;color:var(--text-muted);">일치하는 제안이 없습니다. Enter를 눌러 전체 목록에서 검색할 수 있습니다.</div>`;
  } else {
    html += `<div class="ac-footer"><span>Enter 전체 검색</span><span>↑↓ 이동 · Esc 닫기</span></div>`;
  }

  panelEl.innerHTML = html;
  panelEl.classList.remove("hidden");
}

function renderFilterPopover(hostEl, popoverKey, state, routes, evaluated, routeSearchText = "") {
  if (!hostEl || !popoverKey) {
    if (hostEl) {
      hostEl.classList.add("hidden");
      hostEl.innerHTML = "";
    }
    return;
  }

  const f = state.filters;
  let headTitle = "";
  let bodyHtml = "";
  let footHtml = `<button type="button" class="btn-secondary btn-sm" data-pop-reset="${escHtml(popoverKey)}">초기화</button><button type="button" class="btn-primary btn-sm" data-pop-close="1">${evaluated.filtered.length}개 결과 보기</button>`;

  if (popoverKey === "priceBasis") {
    headTitle = "가격 필터 기준";
    const opts = [
      { v: "REAL_AVG", t: "최근 5건 실거래 평균", d: "국토부 최근 거래 평균가 기준" },
      { v: "REAL_LATEST", t: "직전 실거래 계약가", d: "가장 최근 체결된 1건 기준" },
      { v: "ASKING_MIN", t: "네이버 매매 최저호가", d: "현재 등록된 매물 최저 호가 기준" },
    ];
    bodyHtml = opts
      .map(
        (o) => `<button type="button" class="choice-btn ${f.priceBasis === o.v ? "active" : ""}" style="text-align:left;padding:10px 12px;" data-set-basis="${o.v}">
          <div>${o.t}</div><div style="font-size:11.5px;font-weight:400;color:var(--text-muted);margin-top:2px;">${o.d}</div>
        </button>`
      )
      .join("");
  } else if (popoverKey === "price") {
    headTitle = `가격 범위 (${getPriceBasisLabel(f.priceBasis)})`;
    const presets = [
      { l: "전체", min: null, max: null },
      { l: "5억 이하", min: null, max: 5 },
      { l: "6억 이하", min: null, max: 6 },
      { l: "7억 이하", min: null, max: 7 },
      { l: "9억 이하", min: null, max: 9 },
      { l: "12억 이하", min: null, max: 12 },
    ];
    bodyHtml = `
      <div class="range-inputs">
        <div class="input-unit-wrap"><input type="number" id="popMinPrice" step="0.5" min="0" max="25" placeholder="최소" value="${f.minPrice ?? ""}" /><span>억</span></div>
        <span style="color:var(--text-muted)">~</span>
        <div class="input-unit-wrap"><input type="number" id="popMaxPrice" step="0.5" min="0" max="25" placeholder="상한 없음" value="${f.maxPrice ?? ""}" /><span>억</span></div>
      </div>
      <div class="choice-grid cols-3">
        ${presets
          .map(
            (p) =>
              `<button type="button" class="choice-btn ${f.minPrice === p.min && f.maxPrice === p.max && !f.maxPriceExclusive ? "active" : ""}" data-price-preset="${p.min ?? ""}|${p.max ?? ""}">${p.l}</button>`
          )
          .join("")}
      </div>
      <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;">
        <input type="checkbox" id="popAskBelowReal" ${f.onlyAskBelowReal ? "checked" : ""} />
        <span>실거래 평균보다 낮은 호가 단지만 (참고 · 호가 면적 미검증)</span>
      </label>
    `;
  } else if (popoverKey === "size") {
    headTitle = "평형대 선택 (복수 가능)";
    const sizes = [
      { v: "20", l: "20평대 (~65㎡)" },
      { v: "30", l: "30평대 (66~95㎡)" },
      { v: "40", l: "40평대 이상 (96㎡~)" },
    ];
    bodyHtml = `
      <div class="choice-grid">
        <button type="button" class="choice-btn ${f.sizeGroups.length === 0 ? "active" : ""}" data-size-toggle="ALL">전체 평형</button>
        ${sizes
          .map(
            (s) =>
              `<button type="button" class="choice-btn ${f.sizeGroups.includes(s.v) ? "active" : ""}" data-size-toggle="${s.v}">${s.l}</button>`
          )
          .join("")}
      </div>
    `;
  } else if (popoverKey === "commute") {
    headTitle = "H3 출근시간 · 정류장 거리 · 도착시각";
    const commOpts = [
      { v: null, l: "전체" },
      { v: 12, l: "12분 이내" },
      { v: 15, l: "15분 이내" },
      { v: 20, l: "20분 이내" },
      { v: 25, l: "25분 이내" },
      { v: 30, l: "30분 이내" },
    ];
    const distOpts = [
      { v: null, l: "전체" },
      { v: 300, l: "300m 이내" },
      { v: 500, l: "500m 이내" },
      { v: 650, l: "650m 이내" },
    ];
    const arrOpts = [null, "07:30", "08:00", "08:30", "09:00", "09:30"];
    const schOpts = [
      { v: "regular", l: "정규 배차 우선" },
      { v: "all", l: "정규+교대 모두" },
      { v: "shift", l: "교대조만" },
    ];
    bodyHtml = `
      <div>
        <div class="field-label" style="margin-bottom:6px;">예상 총 출근시간 (도보+셔틀)</div>
        <div class="choice-grid cols-3">${commOpts
          .map((o) => `<button type="button" class="choice-btn ${f.maxCommuteMinutes === o.v ? "active" : ""}" data-set-commute="${o.v ?? ""}">${o.l}</button>`)
          .join("")}</div>
      </div>
      <div>
        <div class="field-label" style="margin-bottom:6px;">정류장 직선거리</div>
        <div class="choice-grid">${distOpts
          .map((o) => `<button type="button" class="choice-btn ${f.maxWalkDistance === o.v ? "active" : ""}" data-set-dist="${o.v ?? ""}">${o.l}</button>`)
          .join("")}</div>
      </div>
      <div>
        <div class="field-label" style="margin-bottom:6px;">H3 목표 도착시각 (기본 30분 창)</div>
        <div class="choice-grid cols-3">${arrOpts
          .map((t) => `<button type="button" class="choice-btn ${f.arrivalTarget === t ? "active" : ""}" data-set-arrival="${t || ""}">${t ? `${t} 이전` : "전체 배차"}</button>`)
          .join("")}</div>
      </div>
      <div>
        <div class="field-label" style="margin-bottom:6px;">배차 유형</div>
        <div class="choice-grid cols-3">${schOpts
          .map((o) => `<button type="button" class="choice-btn ${f.scheduleType === o.v ? "active" : ""}" data-set-schedule="${o.v}">${o.l}</button>`)
          .join("")}</div>
      </div>
    `;
  } else if (popoverKey === "routes") {
    headTitle = `셔틀 노선 및 지도 레이어 (${f.includedRouteIds.size}/${routes.length})`;
    const qNorm = normalizeText(routeSearchText);
    const tab = f.routeTypeQuick || "ALL";
    const visibleRoutes = routes.filter((r) => {
      if (tab !== "ALL" && r.type !== tab) return false;
      if (!qNorm) return true;
      const hay = normalizeText(`${r.id} ${r.name} ${r.desc} ${(r.stops || []).map((s) => s.name).join(" ")}`);
      return hay.includes(qNorm);
    });

    bodyHtml = `
      <input type="text" id="popRouteSearch" class="text-input" value="${escHtml(routeSearchText)}" placeholder="노선 번호·이름·정류장 검색 (예: R1, 망포, 광교)" />
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
        <div class="segmented-control">
          <button type="button" class="seg-btn ${tab === "ALL" ? "active" : ""}" data-route-tab="ALL">전체 (18)</button>
          <button type="button" class="seg-btn ${tab === "LOCAL" ? "active" : ""}" data-route-tab="LOCAL">근거리 (6)</button>
          <button type="button" class="seg-btn ${tab === "COMMUTE" ? "active" : ""}" data-route-tab="COMMUTE">수원통근 (12)</button>
        </div>
        <div style="display:flex;gap:4px;">
          <button type="button" class="mini-action-btn" data-route-batch="ALL_ON">전체선택</button>
          <button type="button" class="mini-action-btn" data-route-batch="LOCAL_ONLY">근거리만</button>
          <button type="button" class="mini-action-btn" data-route-batch="ALL_OFF">해제</button>
        </div>
      </div>
      <div id="popRouteListWrap" style="display:flex;flex-direction:column;gap:6px;max-height:260px;overflow-y:auto;padding-right:2px;">
        ${buildRouteRowsHtml(visibleRoutes, f, state)}
      </div>
      <div style="border-top:1px solid var(--border-default);padding-top:10px;display:flex;flex-wrap:wrap;gap:12px;font-size:12.5px;">
        <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" data-map-layer="showNetwork" ${state.map.showNetwork ? "checked" : ""} /> 배경 노선망</label>
        <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" data-map-layer="showAllStops" ${state.map.showAllStops ? "checked" : ""} /> 전체 정류장</label>
        <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" data-map-layer="showSelectedRadius" ${state.map.showSelectedRadius ? "checked" : ""} /> 선택 반경원</label>
      </div>
    `;
  } else if (popoverKey === "parking") {
    headTitle = "세대당 최소 주차대수";
    const opts = [
      { v: null, l: "전체" },
      { v: 0.9, l: "0.9대 이상" },
      { v: 1.0, l: "1.0대 이상" },
      { v: 1.2, l: "1.2대 이상 (여유)" },
      { v: 1.4, l: "1.4대 이상" },
    ];
    bodyHtml = `<div class="choice-grid">${opts
      .map((o) => `<button type="button" class="choice-btn ${f.minParking === o.v ? "active" : ""}" data-set-parking="${o.v ?? ""}">${o.l}</button>`)
      .join("")}</div>`;
  } else if (popoverKey === "advanced") {
    headTitle = "상세 조건 & 퀵 프리셋";
    bodyHtml = `
      <div>
        <div class="field-label" style="margin-bottom:6px;">목적별 퀵 프리셋 (기존 검색과 병행)</div>
        <div class="choice-grid">
          <button type="button" class="choice-btn" data-quick-preset="VALUE_7">7억 이하 · 주차 1.0↑</button>
          <button type="button" class="choice-btn" data-quick-preset="FAST_15">출근 15분 초근접</button>
          <button type="button" class="choice-btn" data-quick-preset="NEW_BUILD">신축 (2016년↑)</button>
          <button type="button" class="choice-btn" data-quick-preset="GAP_3">전세차액 3억 이하</button>
        </div>
      </div>
      <div class="range-inputs">
        <div class="input-unit-wrap"><input type="number" id="popMinYear" min="1985" max="2026" placeholder="준공 최소" value="${f.minYear ?? ""}" /><span>년~</span></div>
        <span style="color:var(--text-muted)">~</span>
        <div class="input-unit-wrap"><input type="number" id="popMaxYear" min="1985" max="2026" placeholder="준공 최대" value="${f.maxYear ?? ""}" /><span>년</span></div>
      </div>
      <div class="choice-grid">
        <label class="field-block">
          <span class="field-label">최소 세대수</span>
          <select id="popMinHouseholds" class="compact-select">
            <option value="">전체</option>
            <option value="300" ${f.minHouseholds === 300 ? "selected" : ""}>300세대 이상</option>
            <option value="500" ${f.minHouseholds === 500 ? "selected" : ""}>500세대 이상</option>
            <option value="1000" ${f.minHouseholds === 1000 ? "selected" : ""}>1,000세대 대단지</option>
          </select>
        </label>
        <label class="field-block">
          <span class="field-label">정류장 도보시간</span>
          <select id="popMaxWalkMin" class="compact-select">
            <option value="">전체</option>
            <option value="3" ${f.maxWalkMinutes === 3 ? "selected" : ""}>3분 이내</option>
            <option value="5" ${f.maxWalkMinutes === 5 ? "selected" : ""}>5분 이내</option>
            <option value="8" ${f.maxWalkMinutes === 8 ? "selected" : ""}>8분 이내</option>
          </select>
        </label>
      </div>
      <div class="choice-grid">
        <label class="field-block">
          <span class="field-label">내 보유 현금 (억)</span>
          <div class="input-unit-wrap"><input type="number" id="popCashEok" step="0.5" min="0" max="30" value="${state.cashEok}" /><span>억</span></div>
        </label>
        <label class="field-block">
          <span class="field-label">추가 필요자금 상한</span>
          <div class="input-unit-wrap"><input type="number" id="popMaxFund" step="0.5" min="0" max="20" placeholder="제한 없음" value="${f.maxNeededFund ?? ""}" /><span>억↓</span></div>
        </label>
      </div>
      <label class="field-block">
        <span class="field-label">매매·전세 차액 상한 (억)</span>
        <div class="input-unit-wrap"><input type="number" id="popMaxJeonseGap" step="0.5" min="0" max="15" placeholder="제한 없음" value="${f.maxJeonseGap ?? ""}" /><span>억↓</span></div>
      </label>
      <div style="display:flex;flex-direction:column;gap:6px;font-size:12.5px;border-top:1px solid var(--border-default);padding-top:10px;">
        <strong style="font-size:12px;color:var(--text-secondary);">데이터 신뢰 조건</strong>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" data-adv-flag="onlyHasRealPrice" ${f.onlyHasRealPrice ? "checked" : ""} /> 실거래 확인 가능한 단지만</label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" data-adv-flag="onlyHasAsking" ${f.onlyHasAsking ? "checked" : ""} /> 매매 호가 존재 단지만</label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" data-adv-flag="onlyHasJeonse" ${f.onlyHasJeonse ? "checked" : ""} /> 전세 호가 존재 단지만</label>
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" data-adv-flag="onlyAreaMatched" ${f.onlyAreaMatched ? "checked" : ""} /> 대상 면적 거래 일치 단지만</label>
      </div>
    `;
  }

  hostEl.innerHTML = `
    <div class="popover-head">
      <span>${escHtml(headTitle)}</span>
      <button type="button" class="icon-btn" data-pop-close="1" aria-label="닫기">×</button>
    </div>
    <div class="popover-body">${bodyHtml}</div>
    <div class="popover-foot">${footHtml}</div>
  `;
  hostEl.classList.remove("hidden");
}

function buildRouteRowsHtml(visibleRoutes, f, state) {
  if (!visibleRoutes.length) {
    return `<div style="padding:18px;text-align:center;font-size:12.5px;color:var(--text-muted);">일치하는 노선이 없습니다.</div>`;
  }
  return visibleRoutes
    .map((r) => {
      const checked = f.includedRouteIds.has(r.id);
      const isFocused = state.selection.focusedRouteId === r.id;
      const shortNm = r.name.replace(/^\([^)]+\)\s*/, "");
      return `
        <div class="route-row ${isFocused ? "is-focused" : ""} ${!checked ? "is-disabled" : ""}" style="--route-c:${escHtml(r.color)}">
          <label class="route-row-left">
            <input type="checkbox" data-route-check="${escHtml(r.id)}" ${checked ? "checked" : ""} />
            <div class="route-row-info">
              <div class="route-row-title">
                <span class="route-id-pill">${escHtml(r.id)}</span>
                <span>${escHtml(shortNm)}</span>
                ${r.shiftOnly ? '<span class="ac-badge">교대조</span>' : ""}
              </div>
              <div class="route-row-sub">${escHtml(r.scheduleNote || "")}</div>
            </div>
          </label>
          <div class="route-row-actions">
            <button type="button" class="mini-action-btn ${isFocused ? "active" : ""}" data-route-focus="${escHtml(r.id)}" title="기존 체크를 유지한 채 지도에서 강조">강조</button>
            <button type="button" class="mini-action-btn" data-route-solo="${escHtml(r.id)}" title="이 노선만 검색 대상으로 선택">단독</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function updateFilterTriggerLabels(state, routes) {
  const f = state.filters;
  const setPill = (id, text, active) => {
    const el = document.getElementById(id);
    if (!el) return;
    const span = el.querySelector(".pill-text");
    if (span) span.textContent = text;
    el.classList.toggle("is-active", Boolean(active));
    el.classList.toggle("is-open", state.openPopover === el.dataset.popover);
  };

  setPill("filterBtnPriceBasis", getPriceBasisLabel(f.priceBasis), f.priceBasis !== "REAL_AVG");

  let priceTxt = "가격 전체";
  if (f.minPrice !== null && f.maxPrice !== null) {
    priceTxt = f.maxPriceExclusive ? `${f.minPrice}억대` : `${f.minPrice}~${f.maxPrice}억`;
  } else if (f.maxPrice !== null) {
    priceTxt = `${f.maxPrice}억↓`;
  } else if (f.minPrice !== null) {
    priceTxt = `${f.minPrice}억↑`;
  }
  setPill("filterBtnPrice", priceTxt, f.minPrice !== null || f.maxPrice !== null || f.onlyAskBelowReal);

  const sizeTxt = f.sizeGroups.length > 0 ? f.sizeGroups.map((s) => `${s}평대`).join("·") : "평형 전체";
  setPill("filterBtnSize", sizeTxt, f.sizeGroups.length > 0 || f.exactAreaM2 !== null);

  const commParts = [];
  if (f.maxCommuteMinutes !== null) commParts.push(`${f.maxCommuteMinutes}분↓`);
  if (f.maxWalkDistance !== null) commParts.push(`${f.maxWalkDistance}m`);
  if (f.arrivalTarget) commParts.push(`${f.arrivalTarget}도착`);
  if (f.scheduleType !== "regular") commParts.push(f.scheduleType === "shift" ? "교대조" : "전체배차");
  setPill("filterBtnCommute", commParts.length > 0 ? commParts.join(" · ") : "출근·정류장", commParts.length > 0);

  setPill(
    "filterBtnRoutes",
    f.includedRouteIds.size === routes.length ? `셔틀 노선 ${routes.length}` : `셔틀 노선 ${f.includedRouteIds.size}/${routes.length}`,
    f.includedRouteIds.size < routes.length || Boolean(state.selection.focusedRouteId)
  );
  const mapBadge = document.getElementById("mapRoutesBadge");
  if (mapBadge) mapBadge.textContent = String(f.includedRouteIds.size);

  setPill("filterBtnParking", f.minParking !== null ? `주차 ${f.minParking}대↑` : "주차 전체", f.minParking !== null);

  const advCnt = [
    f.minYear !== null || f.maxYear !== null,
    f.minHouseholds !== null,
    f.maxWalkMinutes !== null,
    f.maxJeonseGap !== null,
    f.maxNeededFund !== null,
    f.onlyHasRealPrice,
    f.onlyHasAsking,
    f.onlyHasJeonse,
    f.onlyAreaMatched,
  ].filter(Boolean).length;
  setPill("filterBtnAdvanced", "상세 조건", advCnt > 0);
  const advDot = document.getElementById("advancedFilterCount");
  if (advDot) {
    advDot.textContent = String(advCnt);
    advDot.classList.toggle("hidden", advCnt === 0);
  }
}
