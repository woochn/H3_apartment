// Application Bootstrap, Background Snapshot Sync, Keyboard Navigation & Mobile/Embed Handlers
(function bootstrapApp() {
  // Export pure modules cleanly when imported in Node tests
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

  // 1. Standalone vs Embedded iframe detection
  let isEmbedded = false;
  try {
    isEmbedded = window.self !== window.top;
  } catch (_) {
    isEmbedded = true;
  }
  document.documentElement.classList.toggle("standalone", !isEmbedded);

  // 2. Hydrate initial data immediately from EMBEDDED_PRICES_DATA (zero network wait!)
  const initialHydrated = hydrateApartmentsWithPrices(STATIC_APARTMENTS, EMBEDDED_PRICES_DATA);
  let apartments = initialHydrated.apartments;
  let apartmentsById = new Map(apartments.map((a) => [a.id, a]));
  const uniqueStops = buildUniqueStops(SHUTTLE_ROUTES);
  precomputeApartmentRouteCache(apartments, SHUTTLE_ROUTES);
  let searchIndex = buildSearchIndex(apartments, SHUTTLE_ROUTES, LIVING_AREAS);

  const store = createStore(createInitialState(SHUTTLE_ROUTES));
  store.getState().dataStatus = {
    source: "embedded",
    updatedAt: (EMBEDDED_PRICES_DATA && EMBEDDED_PRICES_DATA.updatedAt) || "",
    remoteError: null,
    hasPrevCachedItems: initialHydrated.hasPrevCachedItems,
  };

  let lastEvaluated = null;
  let lastAcData = null;
  let acHighlightIdx = -1;
  let routeSearchText = "";
  let isComposing = false;
  let searchDebounce = null;
  let toastTimer = null;

  function showToast(msg) {
    const host = document.getElementById("toastHost");
    if (!host) return;
    host.innerHTML = `<div class="toast-msg">${escHtml(msg)}</div>`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      host.innerHTML = "";
    }, 2400);
  }

  function updateSyncBadges(state) {
    const ds = state.dataStatus;
    const pillText = document.getElementById("syncStatusText");
    const pillDot = document.getElementById("syncStatusDot");
    const menuMeta = document.getElementById("syncStatusMeta");
    const shortTime = ds.updatedAt ? ds.updatedAt.slice(5) : "";

    let label = shortTime ? `${shortTime} 저장 데이터` : "저장 데이터";
    let warn = false;
    if (ds.source === "remote") {
      label = shortTime ? `${shortTime} 갱신` : "최신 JSON 갱신";
    } else if (ds.source === "fallback") {
      label = shortTime ? `${shortTime} 저장본 사용` : "저장본 사용";
      warn = true;
    }
    if (pillText) pillText.textContent = label;
    if (pillDot) pillDot.classList.toggle("warn", warn);
    if (menuMeta) menuMeta.textContent = `데이터 기준: ${ds.updatedAt || "-"} (${ds.source === "remote" ? "최신 JSON" : "내장본"})`;
  }

  function saveRecentSearch(q) {
    const clean = String(q || "").trim();
    if (!clean || clean.length < 2) return;
    store.update((s) => {
      s.recentSearches = [clean, ...s.recentSearches.filter((x) => x !== clean)].slice(0, 10);
      store.persistUserPrefs();
    }, "recent");
  }

  function closeAutocomplete() {
    const ac = document.getElementById("searchAutocomplete");
    const inp = document.getElementById("globalSearchInput");
    if (ac) ac.classList.add("hidden");
    if (inp) inp.setAttribute("aria-expanded", "false");
    acHighlightIdx = -1;
  }

  function openAutocomplete() {
    const state = store.getState();
    const ac = document.getElementById("searchAutocomplete");
    const inp = document.getElementById("globalSearchInput");
    if (!ac || !inp) return;
    lastAcData = buildAutocompleteData(inp.value, {
      apartments,
      routes: SHUTTLE_ROUTES,
      areas: LIVING_AREAS,
      landmarks: { h3Campus: H3_CAMPUS, h1Campus: H1_CAMPUS, subwayStations: SUBWAY_STATIONS },
      searchIndex,
      visibleIdSet: lastEvaluated ? lastEvaluated.visibleIdSet : null,
      commuteById: lastEvaluated ? lastEvaluated.commuteById : null,
      recentSearches: state.recentSearches,
    });
    renderAutocomplete(ac, lastAcData, acHighlightIdx);
    inp.setAttribute("aria-expanded", "true");
  }

  // 3. Map Controller
  const mapCtrl = createMapController("map", {
    onAptClick(aptId) {
      selectApartment(aptId, true);
    },
    onAptHover(aptId) {
      const s = store.getState();
      const prev = s.selection.hoveredApartmentId;
      if (prev === aptId) return;
      s.selection.hoveredApartmentId = aptId;
      mapCtrl.updateHoverMarker(prev, aptId);
    },
    onRouteHover(routeId) {
      const s = store.getState();
      if (s.selection.hoveredRouteId === routeId) return;
      s.selection.hoveredRouteId = routeId;
      mapCtrl.updateRouteHoverOnly({
        state: s,
        routes: SHUTTLE_ROUTES,
        uniqueStops,
        apartmentsById,
        evaluated: lastEvaluated,
      });
    },
    onRouteClick(routeId) {
      store.update((s) => {
        s.selection.focusedRouteId = s.selection.focusedRouteId === routeId ? null : routeId;
      }, "routeFocus");
      const r = SHUTTLE_ROUTES.find((x) => x.id === routeId);
      if (r && store.getState().selection.focusedRouteId) {
        mapCtrl.fitPoints((r.stops || []).map((st) => [st.lat, st.lng]), [50, 50], 15);
      }
    },
    onUserMoveEnd() {
      const s = store.getState();
      if (!s.map.boundsDirty) {
        s.map.boundsDirty = true;
        document.getElementById("searchThisAreaBtn")?.classList.remove("hidden");
      }
    },
    onMapBlankClick() {
      const s = store.getState();
      if (s.openPopover) {
        store.update((st) => { st.openPopover = null; }, "popover");
      }
    },
  });

  function selectApartment(aptId, fromMap = false) {
    const apt = apartmentsById.get(aptId);
    if (!apt) return;
    const isMobile = window.innerWidth <= 960;
    const s = store.getState();

    // On mobile map-only mode, tapping a marker opens compact bottom summary card using separate previewApartmentId!
    if (isMobile && fromMap && s.mobileMode === "map") {
      store.update((st) => {
        st.selection.previewApartmentId = aptId;
      }, "mobilePreview");
      renderMobileMapCard(apt);
      return;
    }

    // Atomic state update: prevents mobileMode="map" + leftMode="detail" conflict!
    renderMobileMapCard(null);
    store.update((st) => {
      st.selection.previewApartmentId = null;
      st.selection.apartmentId = aptId;
      st.selection.focusedStopKey = null;
      if (st.viewMode === "table") st.viewMode = "split";
      if (isMobile) st.mobileMode = "list";
    }, "selection");

    mapCtrl.panToIfNeeded(apt.lat, apt.lng, 15);
  }

  function renderMobileMapCard(apt) {
    const card = document.getElementById("mobileMapCard");
    if (!card) return;
    if (!apt) {
      card.classList.add("hidden");
      card.innerHTML = "";
      return;
    }
    const com = lastEvaluated?.commuteById.get(apt.id);
    const fin = lastEvaluated?.financeById.get(apt.id);
    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
        <div style="min-width:0;">
          <div style="font-size:15px;font-weight:800;">${escHtml(apt.name)}</div>
          <div style="font-size:12.5px;color:var(--text-secondary);margin-top:2px;">
            ${escHtml(getShortAreaLabel(apt.primaryArea))} · ${escHtml(apt.sizeText)} · ${com?.totalCommuteMin != null ? `출근 ${com.totalCommuteMin}분` : "정규 없음"}
          </div>
        </div>
        <div class="numeric" style="text-align:right;flex-shrink:0;">
          <div style="font-size:16px;font-weight:800;">${fin?.activePrice != null ? formatEok(fin.activePrice) : "미확인"}</div>
          <button type="button" class="btn-primary btn-sm" style="margin-top:6px;" id="mobileCardOpenDetail" data-apt-id="${escHtml(apt.id)}">상세 보기</button>
        </div>
      </div>
    `;
    card.classList.remove("hidden");
  }

  // 4. Master Render Dispatcher (surgical updates by reason!)
  function renderAll(state, reason = "full") {
    const appEl = document.getElementById("app");
    if (appEl) {
      appEl.dataset.viewMode = state.viewMode;
      appEl.dataset.mobileMode = state.mobileMode;
      appEl.dataset.leftMode = state.selection.apartmentId ? "detail" : "list";
    }

    // Header buttons & view tabs
    document.getElementById("viewBtnSplit")?.classList.toggle("active", state.viewMode === "split");
    document.getElementById("viewBtnTable")?.classList.toggle("active", state.viewMode === "table");
    document.getElementById("tablePane")?.classList.toggle("hidden", state.viewMode !== "table");

    document.querySelectorAll(".mobile-mode-switch .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mobileMode === state.mobileMode);
    });
    if (state.mobileMode !== "map") {
      renderMobileMapCard(null);
    }

    const favBadge = document.getElementById("favCountBadge");
    if (favBadge) favBadge.textContent = String(state.favorites.size);
    const favBtn = document.getElementById("favOnlyBtn");
    if (favBtn) {
      favBtn.classList.toggle("active", state.filters.favoritesOnly);
      favBtn.setAttribute("aria-pressed", String(state.filters.favoritesOnly));
    }
    const compBadge = document.getElementById("compareCountBadge");
    if (compBadge) compBadge.textContent = `${state.compareIds.length}/4`;

    // Fast path: mobile map preview pin only
    if (reason === "mobilePreview" && lastEvaluated) {
      mapCtrl.render({
        state,
        routes: SHUTTLE_ROUTES,
        uniqueStops,
        apartmentsById,
        evaluated: lastEvaluated,
      });
      return;
    }

    // Fast path: favorite/compare toggle when NOT filtering by favoritesOnly -> patch only single row + marker!
    if (reason.startsWith("singleRow:") && !state.filters.favoritesOnly && lastEvaluated) {
      const targetId = reason.split(":")[1];
      const apt = apartmentsById.get(targetId);
      if (apt) {
        patchSingleRow(
          apt,
          lastEvaluated.commuteById.get(targetId),
          lastEvaluated.financeById.get(targetId),
          state,
          lastEvaluated.effectiveFilters.priceBasis
        );
        if (state.selection.apartmentId === targetId) {
          renderDetailPane(document.getElementById("detailPane"), apt, lastEvaluated, state);
        }
        renderCompareTray(document.getElementById("compareTray"), apartmentsById, state);
        mapCtrl.render({
          state,
          routes: SHUTTLE_ROUTES,
          uniqueStops,
          apartmentsById,
          evaluated: lastEvaluated,
        });
        return;
      }
    }

    // Fast path: popover only
    if (reason === "popover" && lastEvaluated) {
      updateFilterTriggerLabels(state, SHUTTLE_ROUTES);
      renderFilterPopover(
        document.getElementById("filterPopoverHost"),
        state.openPopover,
        state,
        SHUTTLE_ROUTES,
        lastEvaluated,
        routeSearchText
      );
      return;
    }

    // Full or filter evaluation
    lastEvaluated = evaluateDataset(apartments, SHUTTLE_ROUTES, LIVING_AREAS, state, searchIndex);
    const activeChips = buildActiveFilterChips(state, SHUTTLE_ROUTES, lastEvaluated.parsedQuery);

    updateSyncBadges(state);
    updateFilterTriggerLabels(state, SHUTTLE_ROUTES);

    // Search clear button visibility
    const clearBtn = document.getElementById("searchClearBtn");
    if (clearBtn) clearBtn.classList.toggle("hidden", !state.query);

    // Living area & active chips bars (both left panel and table view)
    renderAreaChips(document.getElementById("areaChipsBar"), LIVING_AREAS, state, lastEvaluated);
    renderAreaChips(document.getElementById("tableAreaChipsBar"), LIVING_AREAS, state, lastEvaluated);
    renderActiveFiltersBar(document.getElementById("activeFiltersBar"), activeChips);
    renderActiveFiltersBar(document.getElementById("tableActiveFiltersBar"), activeChips);

    // Count & basis hint
    const countTxt = `${lastEvaluated.filtered.length}개 단지`;
    const cntEl = document.getElementById("resultCountLabel");
    if (cntEl) cntEl.textContent = countTxt;
    const mobCntEl = document.getElementById("mobileResultCount");
    if (mobCntEl) mobCntEl.textContent = countTxt;
    const tblCntEl = document.getElementById("tableCountLabel");
    if (tblCntEl) tblCntEl.textContent = countTxt;
    const basisHint = document.getElementById("listBasisHint");
    if (basisHint) basisHint.textContent = `${getPriceBasisLabel(lastEvaluated.effectiveFilters.priceBasis)} 기준`;

    const sortSel = document.getElementById("sortSelect");
    if (sortSel && sortSel.value !== state.sortKey) {
      const hasOpt = Array.from(sortSel.options).some((o) => o.value === state.sortKey);
      if (hasOpt) sortSel.value = state.sortKey;
    }

    // List vs Detail left pane toggle (skip re-rendering detailPane when typing inside detailCashInput!)
    const listPane = document.getElementById("listPane");
    const detailPane = document.getElementById("detailPane");
    if (state.selection.apartmentId && apartmentsById.has(state.selection.apartmentId)) {
      listPane?.classList.add("hidden");
      detailPane?.classList.remove("hidden");
      if (reason === "detailCashInput") {
        const kv = document.getElementById("detailFinanceKv");
        const apt = apartmentsById.get(state.selection.apartmentId);
        const fin = lastEvaluated.financeById.get(apt.id);
        const eb = lastEvaluated.effectiveFilters.priceBasis;
        if (kv && fin) {
          kv.innerHTML = `
            <div class="kv-row"><span class="kv-key">기준 가격 (${escHtml(getPriceBasisLabel(eb))})</span><span class="kv-val numeric">${fin.activePrice !== null ? formatKoreanWonDetail(fin.activePrice) : "가격 미확인"}</span></div>
            <div class="kv-row"><span class="kv-key">보유 현금</span><span class="kv-val numeric">${formatKoreanWonDetail(state.cashEok)}</span></div>
            <div class="kv-row"><span class="kv-key">예상 추가 필요자금</span><span class="kv-val numeric" style="color:var(--accent-hover)">${fin.neededFund !== null ? (fin.neededFund <= 0 ? "보유 현금 범위 내" : formatKoreanWonDetail(fin.neededFund)) : "계산 불가"}</span></div>
          `;
        }
      } else {
        renderDetailPane(detailPane, apartmentsById.get(state.selection.apartmentId), lastEvaluated, state);
      }
    } else {
      detailPane?.classList.add("hidden");
      listPane?.classList.remove("hidden");
      const relax =
        lastEvaluated.filtered.length === 0
          ? computeRelaxationSuggestions(apartments, SHUTTLE_ROUTES, LIVING_AREAS, state, searchIndex)
          : [];
      renderCompactList(document.getElementById("aptList"), lastEvaluated, state, relax);
    }

    // Comparison table if active
    if (state.viewMode === "table") {
      renderComparisonTable(document.getElementById("tableScrollWrap"), lastEvaluated, state);
    }

    // Open filter popover sync (NEVER destroy active input elements while user is typing!)
    if (state.openPopover) {
      if (reason === "popoverInput") {
        const closeBtn = document.querySelector("#filterPopoverHost [data-pop-close='1']");
        if (closeBtn) closeBtn.textContent = `${lastEvaluated.filtered.length}개 결과 보기`;
      } else {
        renderFilterPopover(
          document.getElementById("filterPopoverHost"),
          state.openPopover,
          state,
          SHUTTLE_ROUTES,
          lastEvaluated,
          routeSearchText
        );
      }
    } else {
      renderFilterPopover(document.getElementById("filterPopoverHost"), null, state, SHUTTLE_ROUTES, lastEvaluated);
    }

    // Compare tray
    renderCompareTray(document.getElementById("compareTray"), apartmentsById, state);

    // Map metric buttons, focus banner & map layers
    document.querySelectorAll("#mapMetricSwitch .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.metric === state.map.metric);
    });
    document.querySelectorAll(".map-tile-switch .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tile === state.map.tile);
    });

    const focusBanner = document.getElementById("mapFocusBanner");
    const focusText = document.getElementById("mapFocusText");
    if (state.selection.focusedRouteId) {
      const r = SHUTTLE_ROUTES.find((x) => x.id === state.selection.focusedRouteId);
      if (focusBanner && focusText && r) {
        focusText.textContent = `${r.id} ${r.name.replace(/^\([^)]+\)\s*/, "")} 강조 중`;
        focusBanner.classList.remove("hidden");
      }
    } else if (focusBanner) {
      focusBanner.classList.add("hidden");
    }

    document.getElementById("searchThisAreaBtn")?.classList.toggle("hidden", !state.map.boundsDirty);

    mapCtrl.updateLegend(state.map.metric);
    mapCtrl.render({
      state,
      routes: SHUTTLE_ROUTES,
      uniqueStops,
      apartmentsById,
      evaluated: lastEvaluated,
    });
  }

  store.subscribe(renderAll);

  // 5. Helper actions
  function resetAllFilters(keepMapView = false) {
    const searchInput = document.getElementById("globalSearchInput");
    if (searchInput) searchInput.value = "";
    store.update((s) => {
      s.query = "";
      s.filters.areas = [];
      s.filters.priceBasis = "REAL_AVG";
      s.filters.minPrice = null;
      s.filters.maxPrice = null;
      s.filters.maxPriceExclusive = false;
      s.filters.sizeGroups = [];
      s.filters.exactAreaM2 = null;
      s.filters.minParking = null;
      s.filters.minYear = null;
      s.filters.maxYear = null;
      s.filters.minHouseholds = null;
      s.filters.maxWalkDistance = null;
      s.filters.maxWalkMinutes = null;
      s.filters.maxCommuteMinutes = null;
      s.filters.scheduleType = "regular";
      s.filters.arrivalTarget = null;
      s.filters.maxJeonseGap = null;
      s.filters.maxNeededFund = null;
      s.filters.onlyHasRealPrice = false;
      s.filters.onlyHasAsking = false;
      s.filters.onlyHasJeonse = false;
      s.filters.onlyAreaMatched = false;
      s.filters.onlyAskBelowReal = false;
      s.filters.includedRouteIds = new Set(SHUTTLE_ROUTES.map((r) => r.id));
      s.filters.bounds = null;
      s.filters.favoritesOnly = false;
      s.filters.explicitAptIds = null;
      s.filters.explicitAptLabel = "";
      s.selection.focusedRouteId = null;
      s.selection.apartmentId = null;
      s.selection.previewApartmentId = null;
      s.map.boundsDirty = false;
      s.openPopover = null;
      store.persistUserPrefs();
    }, "reset");

    if (!keepMapView) {
      mapCtrl.setViewProgrammatic(37.248, 127.052, 12);
    }
  }

  function removeFilterChip(key) {
    store.update((s) => {
      if (key === "query") {
        s.query = "";
        const inp = document.getElementById("globalSearchInput");
        if (inp) inp.value = "";
      } else if (key.startsWith("area:")) {
        const aid = key.slice(5);
        s.filters.areas = s.filters.areas.filter((x) => x !== aid);
      } else if (key === "price") {
        s.filters.minPrice = null;
        s.filters.maxPrice = null;
        s.filters.maxPriceExclusive = false;
      } else if (key === "size") {
        s.filters.sizeGroups = [];
      } else if (key === "year") {
        s.filters.minYear = null;
        s.filters.maxYear = null;
      } else if (key === "routes") {
        s.filters.includedRouteIds = new Set(SHUTTLE_ROUTES.map((r) => r.id));
        store.persistUserPrefs();
      } else if (key === "scheduleType") {
        s.filters.scheduleType = "regular";
      } else if (key === "bounds") {
        s.filters.bounds = null;
      } else if (key === "explicitAptIds") {
        s.filters.explicitAptIds = null;
        s.filters.explicitAptLabel = "";
      } else if (key in s.filters) {
        s.filters[key] = typeof s.filters[key] === "boolean" ? false : null;
      }
    }, "chipRemove");
  }

  function toggleFavorite(aptId) {
    store.update((s) => {
      if (s.favorites.has(aptId)) s.favorites.delete(aptId);
      else s.favorites.add(aptId);
      store.persistUserPrefs();
    }, `singleRow:${aptId}`);
  }

  function toggleCompare(aptId) {
    const s = store.getState();
    const exists = s.compareIds.includes(aptId);
    if (!exists && s.compareIds.length >= 4) {
      showToast("비교함에는 최대 4개 단지까지 담을 수 있습니다.");
      return;
    }
    store.update((st) => {
      if (exists) st.compareIds = st.compareIds.filter((id) => id !== aptId);
      else st.compareIds = [...st.compareIds, aptId];
      store.persistUserPrefs();
    }, `singleRow:${aptId}`);
  }

  function stepDetail(delta) {
    const s = store.getState();
    if (!s.selection.apartmentId || !lastEvaluated) return;
    const list = lastEvaluated.filtered;
    const idx = list.findIndex((a) => a.id === s.selection.apartmentId);
    if (idx < 0) return;
    const next = list[idx + delta];
    if (!next) return;
    selectApartment(next.id, false);
  }

  function openModal(id) {
    document.getElementById(id)?.classList.remove("hidden");
  }

  function closeModal(id) {
    document.getElementById(id)?.classList.add("hidden");
  }

  function openTimetable(focusRouteId = null) {
    _ttHighlightRouteId = focusRouteId || null;
    if (focusRouteId) _ttActiveType = "ALL";
    openModal("timetableModal");
    renderTimetableModal(SHUTTLE_ROUTES);
    if (focusRouteId) {
      setTimeout(() => {
        document.getElementById(`ttCard_${focusRouteId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
    }
  }

  function validateRemotePricesPayload(data) {
    if (!data || typeof data !== "object" || typeof data.apartments !== "object" || !data.apartments) {
      return false;
    }
    if (typeof data.updatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(data.updatedAt.trim())) {
      return false;
    }
    const keys = Object.keys(data.apartments);
    if (keys.length !== STATIC_APARTMENTS.length) return false;
    for (const base of STATIC_APARTMENTS) {
      const p = data.apartments[base.id];
      if (!p || typeof p !== "object") return false;
      if (p.recentDeals !== undefined && !Array.isArray(p.recentDeals)) return false;
      if (p.realPriceAvgEok !== null && p.realPriceAvgEok !== undefined && !Number.isFinite(Number(p.realPriceAvgEok))) return false;
      if (p.askingMinEok !== null && p.askingMinEok !== undefined && !Number.isFinite(Number(p.askingMinEok))) return false;
    }
    return true;
  }

  // 6. Background External JSON Verification (non-blocking, strict schema & ID set validation)
  async function refreshRemotePrices(customOnly = false) {
    const customUrl = safeStorage.get("H3_CUSTOM_PRICES_JSON_URL", "");
    const urls = [];
    if (customUrl) urls.push(customUrl);
    if (!customOnly) {
      urls.push("./prices.json");
      if (!customUrl) urls.push(DEFAULT_EXTERNAL_PRICES_JSON_URL);
    }

    for (const url of urls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const sep = url.includes("?") ? "&" : "?";
        const resp = await fetch(`${url}${sep}_t=${Date.now()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!resp.ok) continue;
        const data = await resp.json();
        if (!validateRemotePricesPayload(data)) continue;

        // Apply only if newer or different from embedded
        const curUpdated = store.getState().dataStatus.updatedAt;
        const samePayload = JSON.stringify(data.apartments) === JSON.stringify(EMBEDDED_PRICES_DATA.apartments);
        if (samePayload && data.updatedAt === curUpdated) {
          store.update((s) => {
            s.dataStatus = {
              source: "remote",
              updatedAt: data.updatedAt || curUpdated,
              remoteError: null,
              hasPrevCachedItems: s.dataStatus.hasPrevCachedItems,
            };
          }, "sync");
          return true;
        }
        if (curUpdated && data.updatedAt && data.updatedAt < curUpdated) {
          continue;
        }

        const rehydrated = hydrateApartmentsWithPrices(STATIC_APARTMENTS, data);
        apartments = rehydrated.apartments;
        apartmentsById = new Map(apartments.map((a) => [a.id, a]));
        precomputeApartmentRouteCache(apartments, SHUTTLE_ROUTES);
        searchIndex = buildSearchIndex(apartments, SHUTTLE_ROUTES, LIVING_AREAS);

        store.update((s) => {
          s.dataStatus = {
            source: "remote",
            updatedAt: data.updatedAt || curUpdated,
            remoteError: null,
            hasPrevCachedItems: rehydrated.hasPrevCachedItems,
          };
        }, "remoteRefresh");
        return true;
      } catch (err) {
        clearTimeout(timer);
        store.getState().dataStatus.remoteError = String(err && err.message ? err.message : err);
      }
    }

    store.update((s) => {
      if (s.dataStatus.source !== "remote") {
        s.dataStatus.source = "fallback";
      }
    }, "sync");
    return false;
  }

  // 7. Wire Events Cleanly
  const searchInput = document.getElementById("globalSearchInput");
  if (searchInput) {
    searchInput.addEventListener("compositionstart", () => { isComposing = true; });
    searchInput.addEventListener("compositionend", () => {
      isComposing = false;
      handleSearchInput();
    });
    searchInput.addEventListener("input", () => {
      if (isComposing) return;
      handleSearchInput();
    });
    searchInput.addEventListener("focus", () => {
      openAutocomplete();
    });
    searchInput.addEventListener("keydown", (e) => {
      const acPanel = document.getElementById("searchAutocomplete");
      const items = acPanel ? Array.from(acPanel.querySelectorAll(".ac-item")) : [];
      if (e.key === "ArrowDown" && items.length > 0) {
        e.preventDefault();
        acHighlightIdx = (acHighlightIdx + 1) % items.length;
        renderAutocomplete(acPanel, lastAcData, acHighlightIdx);
      } else if (e.key === "ArrowUp" && items.length > 0) {
        e.preventDefault();
        acHighlightIdx = (acHighlightIdx - 1 + items.length) % items.length;
        renderAutocomplete(acPanel, lastAcData, acHighlightIdx);
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (acHighlightIdx >= 0 && items[acHighlightIdx]) {
          items[acHighlightIdx].click();
        } else {
          saveRecentSearch(searchInput.value);
          store.update((s) => {
            s.query = searchInput.value.trim();
            s.selection.apartmentId = null;
          }, "search");
          closeAutocomplete();
        }
      } else if (e.key === "Escape") {
        closeAutocomplete();
        searchInput.blur();
      }
    });
  }

  function handleSearchInput() {
    clearTimeout(searchDebounce);
    const val = searchInput.value;
    document.getElementById("searchClearBtn")?.classList.toggle("hidden", !val);
    acHighlightIdx = -1;
    openAutocomplete();
    searchDebounce = setTimeout(() => {
      store.update((s) => {
        s.query = val.trim();
      }, "search");
    }, 100);
  }

  document.getElementById("searchClearBtn")?.addEventListener("click", () => {
    if (searchInput) searchInput.value = "";
    store.update((s) => { s.query = ""; }, "search");
    openAutocomplete();
    searchInput?.focus();
  });

  // Global click delegation
  document.addEventListener("click", (e) => {
    const t = e.target;

    // Close autocomplete / popovers on outside click
    if (!t.closest("#searchShell")) closeAutocomplete();
    if (!t.closest("#moreMenuWrap")) document.getElementById("moreMenuPanel")?.classList.add("hidden");
    if (!t.closest("#filterPopoverHost") && !t.closest("#filterTriggers") && !t.closest("#mapOpenRoutesBtn")) {
      if (store.getState().openPopover) {
        store.update((s) => { s.openPopover = null; }, "popover");
      }
    }

    // Autocomplete interactions
    const acQueryBtn = t.closest("[data-ac-query]");
    if (acQueryBtn) {
      const q = acQueryBtn.dataset.acQuery;
      if (searchInput) searchInput.value = q;
      saveRecentSearch(q);
      store.update((s) => { s.query = q; s.selection.apartmentId = null; }, "search");
      closeAutocomplete();
      return;
    }
    const acAmbBtn = t.closest("[data-ac-ambiguous]");
    if (acAmbBtn && lastAcData && lastAcData.ambiguousSuggestions) {
      const sug = lastAcData.ambiguousSuggestions[Number(acAmbBtn.dataset.acAmbiguous)];
      if (sug) {
        if (searchInput) searchInput.value = "";
        store.update((s) => {
          s.query = "";
          Object.assign(s.filters, sug.patch);
        }, "ambiguousApply");
        closeAutocomplete();
      }
      return;
    }
    const acItem = t.closest(".ac-item");
    if (acItem) {
      const type = acItem.dataset.acType;
      if (type === "area") {
        const aid = acItem.dataset.acId;
        if (searchInput) searchInput.value = "";
        saveRecentSearch(getShortAreaLabel(aid));
        store.update((s) => {
          s.query = "";
          s.filters.areas = [aid];
          s.selection.apartmentId = null;
        }, "areaJump");
        const pts = apartments.filter((a) => a.primaryArea === aid || a.secondaryAreas.includes(aid)).map((a) => [a.lat, a.lng]);
        mapCtrl.fitPoints(pts);
      } else if (type === "adjacent") {
        const lbl = acItem.dataset.acLabel;
        const ids = (acItem.dataset.acAptIds || "").split(",").filter(Boolean);
        if (searchInput) searchInput.value = "";
        store.update((s) => {
          s.query = "";
          s.filters.areas = [];
          s.filters.explicitAptIds = ids.length > 0 ? ids : null;
          s.filters.explicitAptLabel = `${lbl} 노선 연결 인접 (${ids.length}개)`;
          s.selection.apartmentId = null;
        }, "adjSearch");
        const pts = ids.map((id) => apartmentsById.get(id)).filter(Boolean).map((a) => [a.lat, a.lng]);
        if (pts.length > 0) mapCtrl.fitPoints(pts);
      } else if (type === "apartment") {
        const id = acItem.dataset.acId;
        const a = apartmentsById.get(id);
        if (a) saveRecentSearch(a.name);
        selectApartment(id, false);
      } else if (type === "route") {
        const rid = acItem.dataset.acId;
        if (searchInput) searchInput.value = "";
        saveRecentSearch(rid);
        store.update((s) => {
          s.query = "";
          s.filters.includedRouteIds.add(rid);
          s.selection.focusedRouteId = rid;
          s.selection.apartmentId = null;
          store.persistUserPrefs();
        }, "routeJump");
        const r = SHUTTLE_ROUTES.find((x) => x.id === rid);
        if (r) mapCtrl.fitPoints((r.stops || []).map((st) => [st.lat, st.lng]), [50, 50], 15);
      } else if (type === "stop") {
        const rid = acItem.dataset.acId;
        const lat = parseFloat(acItem.dataset.lat);
        const lng = parseFloat(acItem.dataset.lng);
        store.update((s) => {
          s.filters.includedRouteIds.add(rid);
          s.selection.focusedRouteId = rid;
          s.selection.focusedStopKey = acItem.dataset.acStop;
        }, "stopJump");
        mapCtrl.setViewProgrammatic(lat, lng, 16);
      } else if (type === "subway") {
        mapCtrl.setViewProgrammatic(parseFloat(acItem.dataset.lat), parseFloat(acItem.dataset.lng), 15);
        showToast(`${acItem.dataset.label} 위치로 이동했습니다.`);
      }
      closeAutocomplete();
      return;
    }

    // Header actions
    if (t.closest("#brandResetBtn") || t.closest("#menuResetAllBtn")) {
      resetAllFilters(false);
      document.getElementById("moreMenuPanel")?.classList.add("hidden");
      showToast("모든 조건과 지도를 초기화했습니다.");
      return;
    }
    const viewBtn = t.closest(".view-switcher .seg-btn");
    if (viewBtn) {
      store.update((s) => { s.viewMode = viewBtn.dataset.view; }, "viewMode");
      setTimeout(() => mapCtrl.invalidate(), 80);
      return;
    }
    if (t.closest("#backToSplitBtn")) {
      store.update((s) => { s.viewMode = "split"; }, "viewMode");
      setTimeout(() => mapCtrl.invalidate(), 80);
      return;
    }
    if (t.closest("#openTimetableBtn") || t.closest("#menuTimetableBtn")) {
      document.getElementById("moreMenuPanel")?.classList.add("hidden");
      openTimetable();
      return;
    }
    if (t.closest("#favOnlyBtn")) {
      store.update((s) => { s.filters.favoritesOnly = !s.filters.favoritesOnly; }, "favFilter");
      return;
    }
    if (t.closest("#openCompareBtn") || t.closest("#trayOpenCompareBtn")) {
      openModal("compareModal");
      renderCompareModal(apartmentsById, SHUTTLE_ROUTES, lastEvaluated, store.getState());
      return;
    }
    if (t.closest("#moreMenuBtn")) {
      const p = document.getElementById("moreMenuPanel");
      p?.classList.toggle("hidden");
      return;
    }
    if (t.closest("#menuSyncBtn")) {
      document.getElementById("moreMenuPanel")?.classList.add("hidden");
      openModal("syncModal");
      renderSyncModalInfo(store.getState());
      return;
    }

    // Filter popover triggers (header + map unified button)
    const trig = t.closest("[data-popover]");
    if (trig) {
      const key = trig.dataset.popover;
      store.update((s) => { s.openPopover = s.openPopover === key ? null : key; }, "popover");
      const host = document.getElementById("filterPopoverHost");
      if (host && store.getState().openPopover) {
        const rect = trig.getBoundingClientRect();
        const maxLeft = Math.max(8, window.innerWidth - 436);
        host.style.left = `${Math.min(maxLeft, Math.max(8, rect.left))}px`;
      }
      return;
    }
    if (t.closest("#mapOpenRoutesBtn")) {
      store.update((s) => { s.openPopover = s.openPopover === "routes" ? null : "routes"; }, "popover");
      const host = document.getElementById("filterPopoverHost");
      if (host && store.getState().openPopover) {
        host.style.left = `${Math.max(8, window.innerWidth - 440)}px`;
      }
      return;
    }

    // Popover interior buttons
    if (t.closest("[data-pop-close]")) {
      store.update((s) => { s.openPopover = null; }, "popover");
      return;
    }
    const popReset = t.closest("[data-pop-reset]");
    if (popReset) {
      const k = popReset.dataset.popReset;
      store.update((s) => {
        if (k === "priceBasis") s.filters.priceBasis = "REAL_AVG";
        else if (k === "price") {
          s.filters.minPrice = null;
          s.filters.maxPrice = null;
          s.filters.maxPriceExclusive = false;
          s.filters.onlyAskBelowReal = false;
        } else if (k === "size") {
          s.filters.sizeGroups = [];
          s.filters.exactAreaM2 = null;
        } else if (k === "commute") {
          s.filters.maxCommuteMinutes = null;
          s.filters.maxWalkDistance = null;
          s.filters.arrivalTarget = null;
          s.filters.scheduleType = "regular";
        } else if (k === "routes") {
          s.filters.includedRouteIds = new Set(SHUTTLE_ROUTES.map((r) => r.id));
          s.selection.focusedRouteId = null;
          store.persistUserPrefs();
        } else if (k === "parking") {
          s.filters.minParking = null;
        } else if (k === "advanced") {
          s.filters.minYear = null;
          s.filters.maxYear = null;
          s.filters.minHouseholds = null;
          s.filters.maxWalkMinutes = null;
          s.filters.maxJeonseGap = null;
          s.filters.maxNeededFund = null;
          s.filters.onlyHasRealPrice = false;
          s.filters.onlyHasAsking = false;
          s.filters.onlyHasJeonse = false;
          s.filters.onlyAreaMatched = false;
        }
      }, "popReset");
      return;
    }
    const basisBtn = t.closest("[data-set-basis]");
    if (basisBtn) {
      store.update((s) => {
        s.filters.priceBasis = basisBtn.dataset.setBasis;
        s.map.metric = basisBtn.dataset.setBasis === "ASKING_MIN" ? "ASKING_MIN" : "REAL_AVG";
      }, "basis");
      return;
    }
    const pricePre = t.closest("[data-price-preset]");
    if (pricePre) {
      const [lo, hi] = pricePre.dataset.pricePreset.split("|");
      store.update((s) => {
        s.filters.minPrice = lo ? parseFloat(lo) : null;
        s.filters.maxPrice = hi ? parseFloat(hi) : null;
        s.filters.maxPriceExclusive = false;
      }, "pricePreset");
      return;
    }
    const sizeBtn = t.closest("[data-size-toggle]");
    if (sizeBtn) {
      const v = sizeBtn.dataset.sizeToggle;
      store.update((s) => {
        if (v === "ALL") s.filters.sizeGroups = [];
        else if (s.filters.sizeGroups.includes(v)) s.filters.sizeGroups = s.filters.sizeGroups.filter((x) => x !== v);
        else s.filters.sizeGroups = [...s.filters.sizeGroups, v];
      }, "size");
      return;
    }
    const commBtn = t.closest("[data-set-commute]");
    if (commBtn) {
      store.update((s) => { s.filters.maxCommuteMinutes = commBtn.dataset.setCommute ? Number(commBtn.dataset.setCommute) : null; }, "commute");
      return;
    }
    const distBtn = t.closest("[data-set-dist]");
    if (distBtn) {
      store.update((s) => { s.filters.maxWalkDistance = distBtn.dataset.setDist ? Number(distBtn.dataset.setDist) : null; }, "dist");
      return;
    }
    const arrBtn = t.closest("[data-set-arrival]");
    if (arrBtn) {
      store.update((s) => { s.filters.arrivalTarget = arrBtn.dataset.setArrival || null; }, "arrival");
      return;
    }
    const schBtn = t.closest("[data-set-schedule]");
    if (schBtn) {
      store.update((s) => { s.filters.scheduleType = schBtn.dataset.setSchedule; }, "schedule");
      return;
    }
    const parkBtn = t.closest("[data-set-parking]");
    if (parkBtn) {
      store.update((s) => { s.filters.minParking = parkBtn.dataset.setParking ? parseFloat(parkBtn.dataset.setParking) : null; }, "parking");
      return;
    }
    const rTab = t.closest("[data-route-tab]");
    if (rTab) {
      store.update((s) => { s.filters.routeTypeQuick = rTab.dataset.routeTab; }, "popover");
      return;
    }
    const rBatch = t.closest("[data-route-batch]");
    if (rBatch) {
      const m = rBatch.dataset.routeBatch;
      store.update((s) => {
        s.filters.includedRouteIds.clear();
        if (m === "ALL_ON") SHUTTLE_ROUTES.forEach((r) => s.filters.includedRouteIds.add(r.id));
        else if (m === "LOCAL_ONLY") SHUTTLE_ROUTES.filter((r) => r.type === "LOCAL").forEach((r) => s.filters.includedRouteIds.add(r.id));
        store.persistUserPrefs();
      }, "routeBatch");
      return;
    }
    const rFocus = t.closest("[data-route-focus]");
    if (rFocus) {
      const rid = rFocus.dataset.routeFocus;
      store.update((s) => {
        s.selection.focusedRouteId = s.selection.focusedRouteId === rid ? null : rid;
      }, "routeFocus");
      const r = SHUTTLE_ROUTES.find((x) => x.id === rid);
      if (r && store.getState().selection.focusedRouteId) {
        mapCtrl.fitPoints((r.stops || []).map((st) => [st.lat, st.lng]), [50, 50], 15);
      }
      return;
    }
    const rSolo = t.closest("[data-route-solo]");
    if (rSolo) {
      const rid = rSolo.dataset.routeSolo;
      store.update((s) => {
        s.filters.includedRouteIds = new Set([rid]);
        s.selection.focusedRouteId = rid;
        store.persistUserPrefs();
      }, "routeSolo");
      const r = SHUTTLE_ROUTES.find((x) => x.id === rid);
      if (r) mapCtrl.fitPoints((r.stops || []).map((st) => [st.lat, st.lng]), [50, 50], 15);
      return;
    }
    const qPreset = t.closest("[data-quick-preset]");
    if (qPreset) {
      const p = qPreset.dataset.quickPreset;
      store.update((s) => {
        if (p === "VALUE_7") {
          s.filters.maxPrice = 7;
          s.filters.maxPriceExclusive = false;
          s.filters.minParking = 1.0;
        } else if (p === "FAST_15") {
          s.filters.maxCommuteMinutes = 15;
        } else if (p === "NEW_BUILD") {
          s.filters.minYear = 2016;
        } else if (p === "GAP_3") {
          s.filters.maxJeonseGap = 3.0;
        }
        s.openPopover = null;
      }, "preset");
      return;
    }

    // Living area chips
    const areaBtn = t.closest("[data-area-id]");
    if (areaBtn) {
      const aid = areaBtn.dataset.areaId;
      store.update((s) => {
        if (aid === "ALL") {
          s.filters.areas = [];
        } else if (s.filters.areas.includes(aid)) {
          s.filters.areas = s.filters.areas.filter((x) => x !== aid);
        } else {
          s.filters.areas = [...s.filters.areas, aid];
        }
      }, "area");
      if (aid !== "ALL" && store.getState().filters.areas.length > 0) {
        const pts = lastEvaluated.filtered.map((a) => [a.lat, a.lng]);
        if (pts.length > 0) mapCtrl.fitPoints(pts);
      }
      return;
    }

    // Active filter chips & relax buttons
    const rmChip = t.closest("[data-remove-chip]");
    if (rmChip) {
      removeFilterChip(rmChip.dataset.removeChip);
      return;
    }
    if (t.closest('[data-action="reset-filters"]')) {
      resetAllFilters(true);
      return;
    }
    const relaxBtn = t.closest("[data-relax-key]");
    if (relaxBtn) {
      const k = relaxBtn.dataset.relaxKey;
      if (k === "relaxPrice") {
        store.update((s) => {
          s.filters.maxPrice = Number(((s.filters.maxPrice || 6) + 1).toFixed(1));
          s.filters.maxPriceExclusive = false;
        }, "relax");
      } else if (k === "relaxCommute") {
        store.update((s) => { s.filters.maxCommuteMinutes = (s.filters.maxCommuteMinutes || 15) + 5; }, "relax");
      } else {
        removeFilterChip(k);
      }
      return;
    }

    // Row fav / compare / select
    const favRowBtn = t.closest("[data-row-fav]");
    if (favRowBtn) {
      e.stopPropagation();
      toggleFavorite(favRowBtn.dataset.rowFav);
      return;
    }
    const compRowBtn = t.closest("[data-row-comp]");
    if (compRowBtn) {
      e.stopPropagation();
      toggleCompare(compRowBtn.dataset.rowComp);
      return;
    }
    const aptRow = t.closest(".apt-row");
    if (aptRow && aptRow.dataset.aptId) {
      selectApartment(aptRow.dataset.aptId, false);
      return;
    }

    // Detail navigation & tabs
    if (t.closest("#detailBackBtn")) {
      store.update((s) => { s.selection.apartmentId = null; }, "selection");
      return;
    }
    if (t.closest("#detailPrevBtn")) {
      stepDetail(-1);
      return;
    }
    if (t.closest("#detailNextBtn")) {
      stepDetail(1);
      return;
    }
    const tabBtn = t.closest("[data-detail-tab]");
    if (tabBtn) {
      store.update((s) => { s.activeDetailTab = tabBtn.dataset.detailTab; }, "detailTab");
      return;
    }
    const dRouteFocus = t.closest("[data-detail-route-focus]");
    if (dRouteFocus) {
      const rid = dRouteFocus.dataset.detailRouteFocus;
      store.update((s) => { s.selection.focusedRouteId = rid; }, "routeFocus");
      const r = SHUTTLE_ROUTES.find((x) => x.id === rid);
      if (r) mapCtrl.fitPoints((r.stops || []).map((st) => [st.lat, st.lng]), [50, 50], 15);
      return;
    }
    const dRouteTt = t.closest("[data-detail-route-tt], [data-open-tt], [data-map-route-tt]");
    if (dRouteTt) {
      const rid = dRouteTt.dataset.detailRouteTt || dRouteTt.dataset.openTt || dRouteTt.dataset.mapRouteTt;
      openTimetable(rid || null);
      return;
    }
    const mapRouteFocus = t.closest("[data-map-route-focus]");
    if (mapRouteFocus) {
      const rid = mapRouteFocus.dataset.mapRouteFocus;
      store.update((s) => { s.selection.focusedRouteId = rid; }, "routeFocus");
      return;
    }
    const copyBtn = t.closest("#detailCopyUrlBtn");
    if (copyBtn) {
      const url = copyBtn.dataset.copyUrl;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard
          .writeText(url)
          .then(() => showToast("네이버 부동산 링크를 복사했습니다."))
          .catch(() => {
            document.getElementById("detailUrlFallbackWrap")?.classList.remove("hidden");
            showToast("아래 링크를 직접 선택해 복사해 주세요.");
          });
      } else {
        document.getElementById("detailUrlFallbackWrap")?.classList.remove("hidden");
        showToast("아래 링크를 직접 선택해 복사해 주세요.");
      }
      return;
    }

    // Comparison table sort & row jump
    const tblSort = t.closest("[data-table-sort]");
    if (tblSort) {
      const k = tblSort.dataset.tableSort;
      if (k !== "DEFAULT") {
        store.update((s) => {
          if (s.sortKey === k) s.sortDir = s.sortDir === "asc" ? "desc" : "asc";
          else {
            s.sortKey = k;
            s.sortDir = k === "PARKING_DESC" || k === "YEAR_DESC" || k === "PRICE_DESC" ? "asc" : "asc";
          }
        }, "tableSort");
      }
      return;
    }
    const tblRow = t.closest("[data-table-apt]");
    if (tblRow) {
      selectApartment(tblRow.dataset.tableApt, false);
      setTimeout(() => mapCtrl.invalidate(), 100);
      return;
    }

    // Map overlays
    const metBtn = t.closest("#mapMetricSwitch .seg-btn");
    if (metBtn) {
      store.update((s) => { s.map.metric = metBtn.dataset.metric; }, "mapMetric");
      return;
    }
    const tileBtn = t.closest(".map-tile-switch .seg-btn");
    if (tileBtn) {
      store.update((s) => { s.map.tile = tileBtn.dataset.tile; }, "mapTile");
      return;
    }
    if (t.closest("#mapFocusClearBtn")) {
      store.update((s) => { s.selection.focusedRouteId = null; }, "routeFocus");
      return;
    }
    if (t.closest("#searchThisAreaBtn")) {
      const b = mapCtrl.getBoundsObj();
      store.update((s) => {
        s.filters.bounds = b;
        s.map.boundsDirty = false;
      }, "boundsSearch");
      return;
    }
    if (t.closest("#mapFitAllBtn")) {
      const pts = (lastEvaluated?.filtered || []).map((a) => [a.lat, a.lng]);
      if (pts.length > 0) mapCtrl.fitPoints(pts);
      else mapCtrl.setViewProgrammatic(37.248, 127.052, 12);
      return;
    }

    // Mobile mode switch & mobile map card
    const mobBtn = t.closest(".mobile-mode-switch .seg-btn");
    if (mobBtn) {
      renderMobileMapCard(null);
      store.update((s) => {
        s.mobileMode = mobBtn.dataset.mobileMode;
        s.selection.previewApartmentId = null;
        if (s.mobileMode !== "list") s.selection.apartmentId = null;
      }, "mobileMode");
      setTimeout(() => mapCtrl.invalidate(), 100);
      return;
    }
    const mobDetail = t.closest("#mobileCardOpenDetail");
    if (mobDetail) {
      const id = mobDetail.dataset.aptId;
      renderMobileMapCard(null);
      store.update((s) => {
        s.selection.previewApartmentId = null;
        s.mobileMode = "list";
        s.selection.apartmentId = id;
      }, "selection");
      return;
    }

    // Compare tray & modal buttons
    const trayRm = t.closest("[data-tray-remove], [data-compare-remove]");
    if (trayRm) {
      const id = trayRm.dataset.trayRemove || trayRm.dataset.compareRemove;
      toggleCompare(id);
      if (!document.getElementById("compareModal")?.classList.contains("hidden")) {
        renderCompareModal(apartmentsById, SHUTTLE_ROUTES, lastEvaluated, store.getState());
      }
      return;
    }
    if (t.closest("#trayClearBtn") || t.closest("#clearCompareModalBtn")) {
      store.update((s) => {
        s.compareIds = [];
        store.persistUserPrefs();
      }, "compareClear");
      if (!document.getElementById("compareModal")?.classList.contains("hidden")) {
        renderCompareModal(apartmentsById, SHUTTLE_ROUTES, lastEvaluated, store.getState());
      }
      return;
    }
    const compFocus = t.closest("[data-compare-focus]");
    if (compFocus) {
      closeModal("compareModal");
      selectApartment(compFocus.dataset.compareFocus, false);
      return;
    }

    // Modal close & timetable interactions
    const closeBtn = t.closest("[data-close-modal]");
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }
    if (t.classList && t.classList.contains("modal-backdrop")) {
      t.classList.add("hidden");
      return;
    }
    const ttTab = t.closest("#timetableTypeTabs .seg-btn");
    if (ttTab) {
      _ttActiveType = ttTab.dataset.ttType;
      renderTimetableModal(SHUTTLE_ROUTES);
      return;
    }
    const ttFocus = t.closest("[data-tt-focus-route]");
    if (ttFocus) {
      const rid = ttFocus.dataset.ttFocusRoute;
      closeModal("timetableModal");
      store.update((s) => {
        s.filters.includedRouteIds.add(rid);
        s.selection.focusedRouteId = rid;
        store.persistUserPrefs();
      }, "routeFocus");
      const r = SHUTTLE_ROUTES.find((x) => x.id === rid);
      if (r) mapCtrl.fitPoints((r.stops || []).map((st) => [st.lat, st.lng]), [50, 50], 15);
      return;
    }

    // Sync modal actions
    if (t.closest("#saveJsonUrlBtn")) {
      const val = (document.getElementById("customJsonUrlInput")?.value || "").trim();
      if (val) safeStorage.set("H3_CUSTOM_PRICES_JSON_URL", val);
      else safeStorage.remove("H3_CUSTOM_PRICES_JSON_URL");
      closeModal("syncModal");
      showToast("최신 prices.json을 확인하는 중...");
      refreshRemotePrices(Boolean(val)).then((ok) => {
        showToast(ok ? "최신 데이터 반영 완료" : "외부 JSON을 불러오지 못해 내장본을 유지합니다.");
      });
      return;
    }
    if (t.closest("#resetJsonUrlBtn")) {
      safeStorage.remove("H3_CUSTOM_PRICES_JSON_URL");
      closeModal("syncModal");
      showToast("내장 스냅샷 설정으로 초기화했습니다.");
      return;
    }
  });

  // Delegated change/input listeners for popovers, sort, detail cash & timetable
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (t.id === "sortSelect") {
      store.update((s) => {
        s.sortKey = t.value;
        s.sortDir = "asc";
      }, "sort");
    } else if (t.id === "popAskBelowReal") {
      store.update((s) => { s.filters.onlyAskBelowReal = t.checked; }, "filter");
    } else if (t.dataset.routeCheck) {
      const rid = t.dataset.routeCheck;
      store.update((s) => {
        if (t.checked) s.filters.includedRouteIds.add(rid);
        else s.filters.includedRouteIds.delete(rid);
        store.persistUserPrefs();
      }, "routeCheck");
    } else if (t.dataset.mapLayer) {
      store.update((s) => { s.map[t.dataset.mapLayer] = t.checked; }, "mapLayer");
    } else if (t.dataset.advFlag) {
      store.update((s) => { s.filters[t.dataset.advFlag] = t.checked; }, "advFlag");
    } else if (t.id === "popMinHouseholds") {
      store.update((s) => { s.filters.minHouseholds = t.value ? Number(t.value) : null; }, "adv");
    } else if (t.id === "popMaxWalkMin") {
      store.update((s) => { s.filters.maxWalkMinutes = t.value ? Number(t.value) : null; }, "adv");
    } else if (t.id === "ttTargetArrival") {
      renderTimetableModal(SHUTTLE_ROUTES);
    }
  });

  document.addEventListener("input", (e) => {
    const t = e.target;
    if (t.id === "popMinPrice") {
      store.update((s) => { s.filters.minPrice = t.value !== "" ? parseFloat(t.value) : null; }, "popoverInput");
    } else if (t.id === "popMaxPrice") {
      store.update((s) => {
        s.filters.maxPrice = t.value !== "" ? parseFloat(t.value) : null;
        s.filters.maxPriceExclusive = false;
      }, "popoverInput");
    } else if (t.id === "popMinYear") {
      store.update((s) => { s.filters.minYear = t.value ? Number(t.value) : null; }, "popoverInput");
    } else if (t.id === "popMaxYear") {
      store.update((s) => { s.filters.maxYear = t.value ? Number(t.value) : null; }, "popoverInput");
    } else if (t.id === "popCashEok") {
      const v = parseFloat(t.value);
      if (Number.isFinite(v) && v >= 0) {
        store.update((s) => { s.cashEok = v; }, "popoverInput");
      }
    } else if (t.id === "detailCashInput") {
      const v = parseFloat(t.value);
      if (Number.isFinite(v) && v >= 0) {
        store.update((s) => { s.cashEok = v; }, "detailCashInput");
      }
    } else if (t.id === "popMaxFund") {
      store.update((s) => { s.filters.maxNeededFund = t.value !== "" ? parseFloat(t.value) : null; }, "popoverInput");
    } else if (t.id === "popMaxJeonseGap") {
      store.update((s) => { s.filters.maxJeonseGap = t.value !== "" ? parseFloat(t.value) : null; }, "popoverInput");
    } else if (t.id === "popRouteSearch") {
      routeSearchText = t.value;
      const wrap = document.getElementById("popRouteListWrap");
      if (wrap) {
        const s = store.getState();
        const qNorm = normalizeText(routeSearchText);
        const tab = s.filters.routeTypeQuick || "ALL";
        const visibleRoutes = SHUTTLE_ROUTES.filter((r) => {
          if (tab !== "ALL" && r.type !== tab) return false;
          if (!qNorm) return true;
          const hay = normalizeText(`${r.id} ${r.name} ${r.desc} ${(r.stops || []).map((st) => st.name).join(" ")}`);
          return hay.includes(qNorm);
        });
        wrap.innerHTML = buildRouteRowsHtml(visibleRoutes, s.filters, s);
      }
    } else if (t.id === "ttSearchInput") {
      renderTimetableModal(SHUTTLE_ROUTES);
    }
  });

  // Hover list row -> surgical marker-only highlight (zero full layer rebuild!)
  let rowHoverTimer = null;
  const aptListEl = document.getElementById("aptList");
  if (aptListEl) {
    aptListEl.addEventListener("mouseover", (e) => {
      const row = e.target.closest(".apt-row");
      const id = row ? row.dataset.aptId : null;
      clearTimeout(rowHoverTimer);
      rowHoverTimer = setTimeout(() => {
        const s = store.getState();
        const prev = s.selection.hoveredApartmentId;
        if (prev !== id) {
          s.selection.hoveredApartmentId = id;
          mapCtrl.updateHoverMarker(prev, id);
        }
      }, 80);
    });
    aptListEl.addEventListener("mouseleave", () => {
      clearTimeout(rowHoverTimer);
      const s = store.getState();
      const prev = s.selection.hoveredApartmentId;
      if (prev !== null) {
        s.selection.hoveredApartmentId = null;
        mapCtrl.updateHoverMarker(prev, null);
      }
    });
  }

  // Handle-only lightweight vertical swipe for mobile sheet (never interferes with list scroll or map pan!)
  const dragHandle = document.getElementById("sheetDragHandle");
  if (dragHandle) {
    let startY = null;
    dragHandle.addEventListener("pointerdown", (e) => {
      startY = e.clientY;
    });
    dragHandle.addEventListener("pointerup", (e) => {
      if (startY === null) return;
      const dy = e.clientY - startY;
      startY = null;
      if (Math.abs(dy) < 28) return;
      const order = ["map", "split", "list"];
      const cur = order.indexOf(store.getState().mobileMode);
      const next = dy < 0 ? Math.min(2, cur + 1) : Math.max(0, cur - 1);
      if (next !== cur) {
        store.update((s) => { s.mobileMode = order[next]; }, "mobileMode");
        setTimeout(() => mapCtrl.invalidate(), 100);
      }
    });
  }

  // Global keyboard shortcuts (disabled inside text inputs/selects/modals)
  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    const anyModalOpen = Array.from(document.querySelectorAll(".modal-backdrop")).some(
      (m) => !m.classList.contains("hidden")
    );

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      searchInput?.focus();
      searchInput?.select();
      return;
    }

    if (e.key === "Escape") {
      if (anyModalOpen) {
        document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
        return;
      }
      if (store.getState().openPopover) {
        store.update((s) => { s.openPopover = null; }, "popover");
        return;
      }
      if (store.getState().selection.apartmentId) {
        store.update((s) => { s.selection.apartmentId = null; }, "selection");
        return;
      }
      if (store.getState().selection.focusedRouteId) {
        store.update((s) => { s.selection.focusedRouteId = null; }, "routeFocus");
        return;
      }
    }

    if (inField || anyModalOpen) return;

    if (e.key === "/") {
      e.preventDefault();
      searchInput?.focus();
    } else if (e.key === "ArrowDown" && store.getState().selection.apartmentId) {
      e.preventDefault();
      stepDetail(1);
    } else if (e.key === "ArrowUp" && store.getState().selection.apartmentId) {
      e.preventDefault();
      stepDetail(-1);
    } else if (e.key.toLowerCase() === "f" && store.getState().selection.apartmentId) {
      toggleFavorite(store.getState().selection.apartmentId);
    } else if (e.key.toLowerCase() === "c" && store.getState().selection.apartmentId) {
      toggleCompare(store.getState().selection.apartmentId);
    }
  });

  // ResizeObserver for Google Sites iframe & responsive transitions
  const mapEl = document.getElementById("map");
  if (typeof ResizeObserver !== "undefined" && mapEl) {
    let roTimer = null;
    const ro = new ResizeObserver(() => {
      clearTimeout(roTimer);
      roTimer = setTimeout(() => mapCtrl.invalidate(), 80);
    });
    ro.observe(mapEl);
  }

  // 8. Start map & render immediately, then check remote JSON in background
  mapCtrl.init(isEmbedded);
  renderAll(store.getState(), "init");
  setTimeout(() => mapCtrl.invalidate(), 150);
  refreshRemotePrices(false);
})();
