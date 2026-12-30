// Modals: Timetable Reverse Calculator, 4-Complex Compare Matrix & Data Sync Info
let _ttActiveType = "ALL";
let _ttHighlightRouteId = null;

function renderTimetableModal(routes) {
  const body = document.getElementById("timetableModalBody");
  if (!body) return;

  const targetArrival = document.getElementById("ttTargetArrival")?.value || "ALL";
  const targetArrMin = targetArrival !== "ALL" ? parseTimeToMinutes(targetArrival) : null;
  const qNorm = normalizeText(document.getElementById("ttSearchInput")?.value || "");

  document.querySelectorAll("#timetableTypeTabs .seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.ttType === _ttActiveType);
  });

  const filtered = routes.filter((r) => {
    if (_ttActiveType !== "ALL" && r.type !== _ttActiveType) return false;
    if (!qNorm) return true;
    const hay = normalizeText(
      `${r.id} ${r.name} ${r.desc} ${r.scheduleNote || ""} ${(r.stops || []).map((s) => s.name).join(" ")} ${(r.regularDepartures || []).join(" ")} ${(r.shiftDepartures || []).join(" ")}`
    );
    return hay.includes(qNorm);
  });

  if (filtered.length === 0) {
    body.innerHTML = `<div class="empty-state"><h3>일치하는 노선 시간표가 없습니다</h3></div>`;
    return;
  }

  let summaryHtml = "";
  if (targetArrMin !== null) {
    const okCount = filtered.filter((r) => {
      const h3Min = getRouteH3ElapsedMin(r);
      return (r.regularDepartures || []).some((t) => {
        const dm = parseTimeToMinutes(t);
        return dm !== null && dm + h3Min <= targetArrMin;
      });
    }).length;
    summaryHtml = `<div class="info-box" style="margin-bottom:12px;border-color:var(--accent-border);background:var(--accent-soft);">
      <strong>H3 ${escHtml(targetArrival)} 이전 도착 역산 결과</strong> — 조회된 ${filtered.length}개 노선 중 <strong>${okCount}개 노선</strong>에 정규 배차가 있습니다. 각 노선의 추천 막차를 확인하세요.
    </div>`;
  }

  body.innerHTML =
    summaryHtml +
    filtered
      .map((r) => {
        const h3Min = getRouteH3ElapsedMin(r);
        const regDeps = r.regularDepartures || [];
        const shiftDeps = r.shiftDepartures || [];
        const firstDep = regDeps[0] || shiftDeps[0] || "06:40";

        let latestValidDep = null;
        if (targetArrMin !== null) {
          const valid = regDeps.filter((t) => {
            const dm = parseTimeToMinutes(t);
            return dm !== null && dm + h3Min <= targetArrMin;
          });
          latestValidDep = valid.length > 0 ? valid[valid.length - 1] : null;
        }

        const regHtml =
          regDeps.length > 0
            ? regDeps
                .map((t) => {
                  const arr = addMinutesToTime(t, h3Min);
                  if (targetArrMin !== null) {
                    const arrMin = parseTimeToMinutes(arr);
                    if (t === latestValidDep) {
                      return `<span class="tt-dep-chip is-best">추천 막차 ${escHtml(t)} (H3 ${escHtml(arr)})</span>`;
                    }
                    if (arrMin !== null && arrMin <= targetArrMin) {
                      return `<span class="tt-dep-chip is-valid">${escHtml(t)} (H3 ${escHtml(arr)})</span>`;
                    }
                    return `<span class="tt-dep-chip is-late">${escHtml(t)} (H3 ${escHtml(arr)})</span>`;
                  }
                  return `<span class="tt-dep-chip">${escHtml(t)} <span style="font-weight:500;color:var(--text-muted)">(H3 ${escHtml(arr)})</span></span>`;
                })
                .join("")
            : `<span style="font-size:12px;color:var(--text-muted);">정규 출근 배차 없음 (교대조 전용)</span>`;

        const shiftHtml =
          shiftDeps.length > 0
            ? `<div class="tt-dep-list"><span style="font-size:12px;font-weight:600;color:var(--slate-pin-text);align-self:center;">교대조:</span>${shiftDeps
                .map((t) => `<span class="tt-dep-chip is-shift">${escHtml(t)} (H3 ${escHtml(addMinutesToTime(t, h3Min))})</span>`)
                .join("")}</div>`
            : "";

        const stopsHtml = (r.stops || [])
          .map((s) => {
            const elMin = Number(s.elapsedMin || 0);
            const firstPass = addMinutesToTime(firstDep, elMin);
            const bestPass = latestValidDep ? addMinutesToTime(latestValidDep, elMin) : null;
            return `
              <div class="tt-stop-item">
                <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                  <strong style="color:${r.color}">${s.no}.</strong> ${escHtml(s.name)}
                </span>
                <span class="numeric" style="flex-shrink:0;color:var(--text-secondary);">
                  ${elMin === 0 ? "시점" : `+${elMin}분`} · 첫차 ${escHtml(firstPass)}${bestPass ? ` · <strong style="color:var(--teal-text)">막차 ${escHtml(bestPass)}</strong>` : ""}
                </span>
              </div>
            `;
          })
          .join("");

        return `
          <div id="ttCard_${escHtml(r.id)}" class="tt-card ${_ttHighlightRouteId === r.id ? "is-highlight" : ""}">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
              <div>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span class="route-id-pill" style="background:${escHtml(r.color)};color:${getContrastInk(r.color)}">${escHtml(r.id)}</span>
                  <strong style="font-size:14.5px;">${escHtml(r.name)}</strong>
                  <span class="ac-badge">${escHtml(r.typeLabel)} · H3 약 ${h3Min}분</span>
                </div>
                <div style="font-size:12px;color:var(--text-secondary);margin-top:3px;">${escHtml(r.desc || "")}</div>
                ${r.multiOriginNote ? `<div class="notice-box" style="margin-top:6px;">${escHtml(r.multiOriginNote)}</div>` : ""}
              </div>
              <button type="button" class="btn-secondary btn-sm" data-tt-focus-route="${escHtml(r.id)}">지도에서 보기</button>
            </div>
            <div style="margin-top:10px;font-size:12px;font-weight:600;color:var(--text-secondary);">1번 정류장 출발 시각 (${escHtml(r.scheduleNote || "")})</div>
            <div class="tt-dep-list">${regHtml}</div>
            ${shiftHtml}
            <div class="tt-stops-grid">${stopsHtml}</div>
          </div>
        `;
      })
      .join("");
}

function renderCompareModal(apartmentsById, routes, evaluated, state) {
  const body = document.getElementById("compareModalBody");
  const badge = document.getElementById("compareModalBadge");
  if (!body) return;
  if (badge) badge.textContent = `${state.compareIds.length}/4`;

  const targets = state.compareIds.map((id) => apartmentsById.get(id)).filter(Boolean);
  if (targets.length === 0) {
    body.innerHTML = `<div class="empty-state"><h3>비교함에 담긴 단지가 없습니다</h3><p>목록이나 상세 화면에서 비교 버튼을 눌러 최대 4개 단지를 담아 나란히 비교하세요.</p></div>`;
    return;
  }

  const routesById = new Map(routes.map((r) => [r.id, r]));
  const items = targets.map((apt) => ({
    apt,
    fin: evaluated.financeById.get(apt.id) || calcFinanceInfo(apt, state.filters.priceBasis, state.cashEok),
    com: evaluated.commuteById.get(apt.id),
  }));

  const bestMin = (vals) => {
    const valid = vals.filter((v) => v !== null && v !== undefined && Number.isFinite(v));
    return valid.length > 0 ? Math.min(...valid) : null;
  };
  const bestMax = (vals) => {
    const valid = vals.filter((v) => v !== null && v !== undefined && Number.isFinite(v));
    return valid.length > 0 ? Math.max(...valid) : null;
  };

  const minAvg = bestMin(items.map((x) => x.apt.realPriceAvgEok));
  const minAsk = bestMin(items.map((x) => x.apt.askingMinEok));
  const minFund = bestMin(items.map((x) => x.fin.neededFund));
  const minGap = bestMin(items.map((x) => (x.fin.jeonseGapEok !== null && x.fin.jeonseGapEok >= 0 ? x.fin.jeonseGapEok : null)));
  const minComm = bestMin(items.map((x) => x.com?.totalCommuteMin));
  const minWalk = bestMin(items.map((x) => x.com?.walkDist));
  const maxPark = bestMax(items.map((x) => x.apt.parking));
  const maxYear = bestMax(items.map((x) => x.apt.year));

  // Highlight best jeonse ratio ONLY when all ratios come from the same MOLIT real-trade source (never mix sources!)
  const ratioItems = items.filter((x) => x.apt.jeonseRatioPct !== null && x.apt.jeonseRatioSource);
  const allRatiosMolit =
    ratioItems.length >= 2 && ratioItems.every((x) => x.apt.jeonseRatioSource === "molit_rent");
  const maxMolitJeonseRatio = allRatiosMolit
    ? bestMax(ratioItems.map((x) => x.apt.jeonseRatioPct))
    : null;

  body.innerHTML = `
    <div style="overflow-x:auto;">
      <table class="compare-matrix">
        <thead>
          <tr>
            <th style="width:140px;">항목</th>
            ${items
              .map(({ apt }) => {
                const hogangUrl = getHogangnonoUrl(apt);
                return `
                <th style="min-width:190px;">
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:6px;">
                    <div>
                      <div style="font-size:14px;font-weight:600;">${escHtml(apt.name)}</div>
                      <div style="font-size:11.5px;font-weight:400;color:var(--text-muted);">${escHtml(apt.dong)}</div>
                    </div>
                    <button type="button" class="icon-btn" style="width:24px;height:24px;" data-compare-remove="${escHtml(apt.id)}" aria-label="제거">${SVG_CLOSE_XS}</button>
                  </div>
                  <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;">
                    <button type="button" class="btn-secondary btn-sm" data-compare-focus="${escHtml(apt.id)}">상세·지도</button>
                    <a href="${escHtml(getNaverLandUrl(apt))}" target="_blank" rel="noopener noreferrer" class="btn-primary btn-sm"><span>네이버</span>${SVG_EXTERNAL_XS}</a>
                    ${hogangUrl ? `<a href="${escHtml(hogangUrl)}" target="_blank" rel="noopener noreferrer" class="btn-secondary btn-sm btn-hogangnono"><span>호갱노노</span>${SVG_EXTERNAL_XS}</a>` : ""}
                  </div>
                </th>`;
              })
              .join("")}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>생활권 / 평형 / 세대</th>
            ${items.map(({ apt }) => `<td>${escHtml(getShortAreaLabel(apt.primaryArea))} · ${escHtml(apt.sizeText)}<div style="font-size:11.5px;color:var(--text-muted);">${apt.households ? `${apt.households}세대` : "-"}</div></td>`).join("")}
          </tr>
          <tr>
            <th>준공 연도</th>
            ${items.map(({ apt }) => `<td class="numeric ${apt.year === maxYear && maxYear !== null ? "is-best" : ""}">${apt.year ? `${apt.year}년` : "—"}</td>`).join("")}
          </tr>
          <tr>
            <th>최근 실거래 평균</th>
            ${items.map(({ apt }) => `<td class="numeric ${apt.realPriceAvgEok === minAvg && minAvg !== null ? "is-best" : ""}">${apt.realPriceAvgEok !== null ? formatEok(apt.realPriceAvgEok) : "미확인"}<div style="font-size:11px;font-weight:400;color:var(--text-muted);">${escHtml(apt.realPriceRangeText)}</div></td>`).join("")}
          </tr>
          <tr>
            <th>1년 최고가 / 등락</th>
            ${items
              .map(({ apt }) => {
                const pa = getDisplayPriceAnalytics(apt);
                if (!pa) return `<td class="numeric">—</td>`;
                const noYearDeals = apt.totalDealsYear === 0 && pa.dealCount1y === 0;
                if (noYearDeals) {
                  return `<td class="numeric" style="color:var(--text-muted);">—<div style="font-size:11px;margin-top:2px;">최근 1년 거래 없음</div></td>`;
                }
                if (!pa.comparable || pa.peak1yEok === null) {
                  return `<td class="numeric" style="color:var(--text-muted);">비교 불가<div style="font-size:11px;margin-top:2px;">연간 ${apt.totalDealsYear}건 · ${!pa.areaComparable ? "면적 혼재" : "조회 미완료"}</div></td>`;
                }
                const subParts = [];
                if (pa.showNewHighBadge) {
                  const hLbl = pa.areaM2 ? `전용 ${Math.round(pa.areaM2)}㎡ 1년 신고가` : "1년 신고가";
                  subParts.push(`<span class="row-high-pill">${escHtml(hLbl)}</span>`);
                } else if (pa.displayVsPeakPct !== null) {
                  subParts.push(`전고가 대비 ${pa.displayVsPeakPct > 0 ? "+" : ""}${pa.displayVsPeakPct.toFixed(1)}%`);
                }
                if (pa.displayLatestDeltaEok !== null) {
                  subParts.push(`직전 ${formatSpread(pa.displayLatestDeltaEok)}`);
                }
                const areaHint = pa.areaM2 ? `전용 ${pa.areaM2}㎡ 기준` : `1년 ${pa.dealCount1y}건`;
                return `<td class="numeric">${formatEok(pa.peak1yEok)}<div style="font-size:11px;font-weight:500;color:var(--text-secondary);margin-top:2px;">${subParts.length ? subParts.join(" · ") : escHtml(areaHint)}</div>${subParts.length && pa.areaM2 ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${escHtml(areaHint)}</div>` : ""}</td>`;
              })
              .join("")}
          </tr>
          <tr>
            <th>직전 실거래</th>
            ${items.map(({ apt }) => `<td class="numeric">${escHtml(apt.realPriceLatestText)}</td>`).join("")}
          </tr>
          <tr>
            <th>네이버 최저호가</th>
            ${items.map(({ apt }) => `<td class="numeric ${apt.askingMinEok === minAsk && minAsk !== null ? "is-best" : ""}">${escHtml(apt.askingPriceText)}<div style="font-size:11px;font-weight:400;color:var(--text-muted);">매물 ${apt.dealArticleCount}건</div></td>`).join("")}
          </tr>
          <tr>
            <th>호가차 (호가-평균)</th>
            ${items.map(({ fin }) => `<td class="numeric">${fin.spreadEok !== null ? `${formatSpread(fin.spreadEok)} (${fin.spreadPct > 0 ? "+" : ""}${fin.spreadPct}%)` : "—"}</td>`).join("")}
          </tr>
          <tr>
            <th>국토부 전세 실거래 / 전세가율</th>
            ${items
              .map(({ apt }) => {
                const jr = getJeonseRatioDisplay(apt);
                const isBest =
                  allRatiosMolit &&
                  maxMolitJeonseRatio !== null &&
                  apt.jeonseRatioSource === "molit_rent" &&
                  apt.jeonseRatioPct === maxMolitJeonseRatio;
                const avgTxt =
                  apt.realJeonseCount > 0 && apt.realJeonseAvgEok !== null
                    ? `${formatEok(apt.realJeonseAvgEok)} (${apt.realJeonseCount}건)`
                    : apt.priceMeta?.rentWindowComplete === false
                    ? "조회 미완료"
                    : "1년 실거래 없음";
                const ratioTxt =
                  jr.ratioPct !== null
                    ? `전세가율 ${jr.ratioPct.toFixed(1)}% (${jr.isRealTrade ? "국토부 실거래" : "네이버 호가 참고"})`
                    : "전세가율 산출 불가";
                const jNotes = [];
                if (apt.priceMeta?.jeonseAreaMatched === false) jNotes.push("면적 혼재 참고");
                if (apt.priceMeta?.usedPreviousJeonse) jNotes.push("이전 수집값 유지");
                const jNoteHtml = jNotes.length > 0 ? `<div style="font-size:11px;color:var(--warn-text);margin-top:2px;">${escHtml(jNotes.join(" · "))}</div>` : "";
                return `<td class="numeric ${isBest ? "is-best" : ""}">${escHtml(avgTxt)}<div style="font-size:11px;font-weight:500;color:var(--text-secondary);margin-top:2px;">${escHtml(ratioTxt)}</div>${jNoteHtml}</td>`;
              })
              .join("")}
          </tr>
          <tr>
            <th>네이버 전세 호가 / 차액 (참고)</th>
            ${items.map(({ apt, fin }) => `<td class="numeric ${fin.jeonseGapEok === minGap && minGap !== null ? "is-best" : ""}">전세 ${escHtml(apt.leaseMinText)} (${apt.leaseArticleCount}건)<div style="font-size:11px;font-weight:500;">단순 차액 ${fin.jeonseGapEok !== null ? formatEok(fin.jeonseGapEok) : "—"}</div></td>`).join("")}
          </tr>
          <tr>
            <th>추가 필요자금 (현금 ${state.cashEok}억)</th>
            ${items.map(({ fin }) => `<td class="numeric ${fin.neededFund === minFund && minFund !== null ? "is-best" : ""}">${fin.neededFund !== null ? (fin.neededFund <= 0 ? "현금 범위 내" : formatEok(fin.neededFund)) : "—"}</td>`).join("")}
          </tr>
          <tr>
            <th>H3 예상 총 출근</th>
            ${items.map(({ com }) => `<td class="numeric ${com?.totalCommuteMin === minComm && minComm !== null ? "is-best" : ""}">${com && com.totalCommuteMin !== null ? `약 ${com.totalCommuteMin}분` : "정규 없음"}<div style="font-size:11px;font-weight:400;color:var(--text-muted);">${com?.best ? `도보 ${com.best.walkMin}분 + 셔틀 ${com.best.busMinToH3}분` : ""}</div></td>`).join("")}
          </tr>
          <tr>
            <th>정류장 직선거리</th>
            ${items.map(({ com }) => `<td class="numeric ${com?.walkDist === minWalk && minWalk !== null ? "is-best" : ""}">${com?.displayStop ? `${com.displayStop.dist}m (예상 ${com.displayStop.walkMin}분)` : "—"}<div style="font-size:11px;font-weight:400;color:var(--text-muted);">${escHtml(com?.displayStop?.stopName || "")}</div></td>`).join("")}
          </tr>
          <tr>
            <th>주요 노선</th>
            ${items.map(({ com }) => {
              const r = com?.displayStop ? routesById.get(com.displayStop.routeId) : null;
              return `<td>${r ? `<strong style="color:${r.color}">${escHtml(r.id)} ${escHtml(r.name.replace(/^\([^)]+\)\s*/, ""))}</strong><div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${escHtml(r.scheduleNote)}</div>` : "—"}</td>`;
            }).join("")}
          </tr>
          <tr>
            <th>세대당 주차</th>
            ${items.map(({ apt }) => `<td class="numeric ${apt.parking === maxPark && maxPark !== null ? "is-best" : ""}">${apt.parking != null ? `${apt.parking.toFixed(2)}대` : "—"}</td>`).join("")}
          </tr>
          <tr>
            <th>내 메모 · 태그</th>
            ${items
              .map(({ apt }) => {
                const m = state.memos && Object.prototype.hasOwnProperty.call(state.memos, apt.id) ? state.memos[apt.id] : null;
                if (!hasAptMemo(m)) return `<td style="color:var(--text-muted);">—</td>`;
                const tagsHtml = (m.tags || [])
                  .map((tg) => `<span class="compare-memo-tag">${escHtml(tg)}</span>`)
                  .join("");
                const rawTxt = String(m.text || "").trim();
                // Truncate raw string FIRST, then escape to prevent broken HTML entities!
                const clipped = rawTxt.length > 72 ? `${rawTxt.slice(0, 72)}…` : rawTxt;
                return `<td>
                  ${tagsHtml ? `<div class="compare-memo-tags">${tagsHtml}</div>` : ""}
                  ${clipped ? `<div class="compare-memo-text">${escHtml(clipped)}</div>` : ""}
                </td>`;
              })
              .join("")}
          </tr>
        </tbody>
      </table>
    </div>
  `;
}

function renderMemoBackupSection(state, pendingImport = null, importError = "") {
  const countEl = document.getElementById("memoBackupCountText");
  const errBanner = document.getElementById("memoStorageErrorBanner");
  const previewBox = document.getElementById("memoImportPreviewBox");
  const summaryEl = document.getElementById("memoImportSummaryText");
  const importErrBox = document.getElementById("memoImportErrorBox");

  const memoCount = Object.keys(state.memos || {}).filter((k) => hasAptMemo(state.memos[k])).length;
  if (countEl) {
    countEl.textContent = `저장된 단지 메모 ${memoCount}개 · 현재 브라우저 로컬 저장`;
  }
  if (errBanner) {
    if (state.memoStorageError) {
      const reasonTxt =
        state.memoStorageError === "quota"
          ? "브라우저 저장 공간이 부족합니다."
          : state.memoStorageError === "blocked"
          ? "브라우저 설정(또는 iframe 제한)으로 로컬 저장이 차단되었습니다."
          : state.memoStorageError === "unavailable"
          ? "현재 환경에서 브라우저 로컬 저장소를 사용할 수 없습니다."
          : "브라우저 로컬 저장에 실패했습니다.";
      errBanner.textContent = `${reasonTxt} 현재 세션 메모는 유지 중이며, JSON 내보내기로 백업할 수 있습니다.`;
      errBanner.classList.remove("hidden");
    } else {
      errBanner.textContent = "";
      errBanner.classList.add("hidden");
    }
  }
  // Always reset import merge radio back to safe default (keep_existing) on modal open / file selection!
  const defaultModeRadio = document.querySelector('input[name="memoImportMode"][value="keep_existing"]');
  if (defaultModeRadio) defaultModeRadio.checked = true;
  if (importErrBox) {
    if (importError) {
      importErrBox.textContent = importError;
      importErrBox.classList.remove("hidden");
    } else {
      importErrBox.textContent = "";
      importErrBox.classList.add("hidden");
    }
  }
  if (previewBox && summaryEl) {
    if (pendingImport && pendingImport.ok) {
      const st = pendingImport.stats;
      const parts = [
        `파일: ${pendingImport.fileName || "backup.json"}`,
        `유효 ${st.totalValid}건 (신규 ${st.newCount}건 · 충돌 ${st.conflictCount}건${st.unknownCount > 0 ? ` · 미등록 ID ${st.unknownCount}건 제외` : ""})`,
      ];
      summaryEl.textContent = parts.join(" — ");
      previewBox.classList.remove("hidden");
    } else {
      summaryEl.textContent = "";
      previewBox.classList.add("hidden");
    }
  }
}

function renderSyncModalInfo(state) {
  const box = document.getElementById("syncDetailInfo");
  const urlInput = document.getElementById("customJsonUrlInput");
  if (urlInput) {
    urlInput.value = safeStorage.get("H3_CUSTOM_PRICES_JSON_URL", "") || "";
  }
  if (!box) return;
  const ds = state.dataStatus;
  const srcLabel =
    ds.source === "remote"
      ? "외부 최신 JSON 반영됨"
      : ds.source === "fallback"
      ? "외부 확인 실패 · 내장 저장 데이터 사용 중"
      : "내장 저장 데이터 사용 중";
  box.innerHTML = `
    <div><strong>현재 상태:</strong> ${escHtml(srcLabel)}</div>
    <div><strong>기준 시각:</strong> ${escHtml(ds.updatedAt || "확인 불가")} (매일 09:00 KST 정기 갱신)</div>
    ${ds.hasPrevCachedItems ? '<div style="color:var(--warn-text);">일부 단지는 API 일시 장애로 이전 수집값을 유지 중입니다.</div>' : ""}
    ${ds.remoteError ? `<div style="color:var(--text-muted);font-size:11.5px;margin-top:4px;">참고: ${escHtml(ds.remoteError)}</div>` : ""}
  `;
}
