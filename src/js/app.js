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
  const validAptIdSet = new Set(STATIC_APARTMENTS.map((a) => a.id));
  let memoIndex = buildMemoSearchIndex(store.getState().memos);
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
  let listDirty = false;
  let pendingMemoImport = null;
  let importReadSeq = 0;
  let lastRenderedMapSelectedKey = "";

  // Per-apartment isolated memo editing state (prevents IME/focus loss, multi-tab clobber, & closed-textarea overwrite!)
  const memoDrafts = new Map(); // aptId -> string
  const memoTimers = new Map(); // aptId -> timeoutId
  const memoComposing = new Map(); // aptId -> boolean
  const memoRevisions = new Map(); // aptId -> number
  const dirtyMemoIds = new Set(); // aptIds actually edited locally (or awaiting retry after storage error)

  function getLiveMemoText(aptId) {
    const st = store.getState();
    const hasLocalEdit = dirtyMemoIds.has(aptId) || memoDrafts.has(aptId) || Boolean(memoComposing.get(aptId));
    const ta = document.getElementById("detailMemoTextarea");
    if (hasLocalEdit && ta && ta.dataset.memoAptId === aptId && st.selection.apartmentId === aptId) {
      return ta.value;
    }
    if (memoDrafts.has(aptId)) return memoDrafts.get(aptId);
    const cur = st.memos[aptId];
    return cur && typeof cur.text === "string" ? cur.text : "";
  }

  function renderMapWithTracking(state) {
    lastRenderedMapSelectedKey = `${state.selection.apartmentId || ""}|${state.selection.previewApartmentId || ""}`;
    mapCtrl.render({
      state,
      routes: SHUTTLE_ROUTES,
      uniqueStops,
      apartmentsById,
      evaluated: lastEvaluated,
    });
  }

  function commitMemo(aptId, rawText, nextTags) {
    if (!aptId || !validAptIdSet.has(aptId)) return;
    const prevTimer = memoTimers.get(aptId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      memoTimers.delete(aptId);
    }
    const rev = (memoRevisions.get(aptId) || 0) + 1;
    memoRevisions.set(aptId, rev);

    const state = store.getState();
    const prevMemo = Object.prototype.hasOwnProperty.call(state.memos, aptId) ? state.memos[aptId] : null;
    const prevHasMemo = hasAptMemo(prevMemo);
    const sanitized = sanitizeMemoEntry(
      { text: rawText, tags: nextTags, updatedAt: new Date().toISOString() },
      false
    );
    const nextHasMemo = hasAptMemo(sanitized);

    // Stage local edit into session map & mark dirty before merging with latest disk state!
    const prevMemos = state.memos;
    const sessionDraftMap = cloneMemoMap(prevMemos);
    if (sanitized) sessionDraftMap[aptId] = sanitized;
    else delete sessionDraftMap[aptId];
    dirtyMemoIds.add(aptId);

    // Multi-tab & error-recovery safe commit: ALWAYS reads latest disk state and applies ONLY dirtyMemoIds!
    const res = persistDirtyMemos(Array.from(dirtyMemoIds), sessionDraftMap, validAptIdSet);
    state.memos = res.memos;
    state.memoStorageError = res.ok ? null : res.reason;
    memoDrafts.delete(aptId);
    if (res.ok) {
      dirtyMemoIds.clear();
    }

    // Update incremental search index for aptId + any other IDs merged from another tab
    updateMemoSearchIndexEntry(memoIndex, aptId, sanitized);
    const mergedKeys = new Set([...Object.keys(prevMemos || {}), ...Object.keys(state.memos || {})]);
    let otherTabChanged = false;
    for (const k of mergedKeys) {
      if (k === aptId) continue;
      const before = prevMemos[k] || null;
      const after = state.memos[k] || null;
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        otherTabChanged = true;
        updateMemoSearchIndexEntry(memoIndex, k, after);
        const otherApt = apartmentsById.get(k);
        if (otherApt && lastEvaluated) {
          patchSingleRow(
            otherApt,
            lastEvaluated.commuteById.get(k),
            lastEvaluated.financeById.get(k),
            state,
            lastEvaluated.effectiveFilters.priceBasis
          );
        }
      }
    }

    const statusText = !res.ok
      ? "기기에 저장 실패 (용량·권한 확인 · JSON 백업 권장)"
      : nextHasMemo
      ? "저장됨"
      : "메모 삭제됨";
    updateDetailMemoSummaryUi(
      document.getElementById("detailPane"),
      aptId,
      sanitized,
      statusText,
      state.memoStorageError
    );

    if (prevHasMemo !== nextHasMemo || otherTabChanged) {
      listDirty = true;
      const apt = apartmentsById.get(aptId);
      if (apt && lastEvaluated) {
        patchSingleRow(
          apt,
          lastEvaluated.commuteById.get(aptId),
          lastEvaluated.financeById.get(aptId),
          state,
          lastEvaluated.effectiveFilters.priceBasis
        );
      }
    }

    // Re-evaluate quietly ONLY when memo filter/query/table depends on memo content (keeps textarea DOM intact!)
    if (state.filters.onlyHasMemo || (state.query && state.query.trim()) || state.viewMode === "table") {
      listDirty = true;
      renderAll(state, "memoSync");
    }
  }

  function scheduleMemoSave(aptId) {
    if (!aptId) return;
    const prevTimer = memoTimers.get(aptId);
    if (prevTimer) clearTimeout(prevTimer);
    const state = store.getState();
    const curMemo = Object.prototype.hasOwnProperty.call(state.memos, aptId) ? state.memos[aptId] : null;
    updateDetailMemoSummaryUi(
      document.getElementById("detailPane"),
      aptId,
      curMemo,
      "저장 중...",
      state.memoStorageError
    );
    const expectedRev = memoRevisions.get(aptId) || 0;
    const tid = setTimeout(() => {
      memoTimers.delete(aptId);
      if (memoComposing.get(aptId)) return;
      if ((memoRevisions.get(aptId) || 0) !== expectedRev) return;
      const st = store.getState();
      const latestMemo = Object.prototype.hasOwnProperty.call(st.memos, aptId) ? st.memos[aptId] : null;
      const tags = latestMemo && Array.isArray(latestMemo.tags) ? latestMemo.tags.slice() : [];
      const text = getLiveMemoText(aptId);
      commitMemo(aptId, text, tags);
    }, 350);
    memoTimers.set(aptId, tid);
  }

  function flushMemoDraft(targetAptId = null, force = false) {
    // Capture live textarea ONLY when detail pane is actively showing that aptId AND user actually edited/composed it!
    const stNow = store.getState();
    const activeTa = document.getElementById("detailMemoTextarea");
    if (
      activeTa &&
      activeTa.dataset.memoAptId &&
      stNow.selection.apartmentId === activeTa.dataset.memoAptId
    ) {
      const taAptId = activeTa.dataset.memoAptId;
      if (
        (!targetAptId || targetAptId === taAptId) &&
        (dirtyMemoIds.has(taAptId) || memoDrafts.has(taAptId) || memoTimers.has(taAptId) || memoComposing.get(taAptId))
      ) {
        memoDrafts.set(taAptId, activeTa.value);
      }
    }

    const ids = targetAptId
      ? [targetAptId]
      : Array.from(new Set([...memoTimers.keys(), ...memoDrafts.keys(), ...memoComposing.keys()]));
    for (const aptId of ids) {
      if (force) {
        memoComposing.set(aptId, false);
      } else if (memoComposing.get(aptId)) {
        continue;
      }
      const hasPending = memoTimers.has(aptId) || memoDrafts.has(aptId);
      if (!hasPending) continue;
      const st = store.getState();
      const latestMemo = Object.prototype.hasOwnProperty.call(st.memos, aptId) ? st.memos[aptId] : null;
      const tags = latestMemo && Array.isArray(latestMemo.tags) ? latestMemo.tags.slice() : [];
      const text = memoDrafts.has(aptId) ? memoDrafts.get(aptId) : getLiveMemoText(aptId);
      commitMemo(aptId, text, tags);
    }
  }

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
      memoIndex,
      visibleIdSet: lastEvaluated ? lastEvaluated.visibleIdSet : null,
      commuteById: lastEvaluated ? lastEvaluated.commuteById : null,
      recentSearches: state.recentSearches,
    });
    renderAutocomplete(ac, lastAcData, acHighlightIdx);
    inp.setAttribute("aria-expanded", "true");
  }

  // 3. Map Controller
  let mobileSheet = null;

  function focusRouteOnMap(routeId, opts = {}) {
    const { toggle = false, fit = true, solo = false, openMobileMap = true } = opts;
    const isMobile = window.innerWidth <= 960;
    const curState = store.getState();
    const curFocused = curState.selection.focusedRouteId;
    const nextId = toggle && curFocused === routeId ? null : routeId;

    if (nextId && isMobile && openMobileMap && curState.selection.apartmentId) {
      flushMemoDraft(curState.selection.apartmentId, true);
    }

    renderMobileMapCard(null);
    store.update((s) => {
      s.selection.previewApartmentId = null;
      s.selection.focusedStopKey = null;
      s.selection.focusedRouteId = nextId;
      if (nextId) {
        if (solo) {
          s.filters.includedRouteIds = new Set([nextId]);
        } else {
          s.filters.includedRouteIds.add(nextId);
        }
        store.persistUserPrefs();
        if (isMobile && openMobileMap) {
          s.selection.apartmentId = null;
          s.mobileMode = "map";
        }
      }
    }, solo ? "routeSolo" : "routeFocus");

    if (nextId && fit) {
      const r = SHUTTLE_ROUTES.find((x) => x.id === nextId);
      if (r) {
        mapCtrl.fitPoints(getRoutePathLatLngs(r), [44, 54], 15);
      }
    }
  }

  function stepFocusedRoute(delta) {
    const s = store.getState();
    const list = SHUTTLE_ROUTES.filter((r) => s.filters.includedRouteIds.has(r.id));
    const pool = list.length > 0 ? list : SHUTTLE_ROUTES;
    if (pool.length === 0) return;
    const curIdx = pool.findIndex((r) => r.id === s.selection.focusedRouteId);
    const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + pool.length) % pool.length;
    focusRouteOnMap(pool[nextIdx].id, { toggle: false, fit: true, openMobileMap: true });
  }

  const mapCtrl = createMapController("map", {
    getMapBottomInsetPx() {
      const s = store.getState();
      const isMobile = window.innerWidth <= 960;
      if (!isMobile) {
        return s.selection.focusedRouteId ? 115 : 0;
      }
      if (mobileSheet) {
        return mobileSheet.getMapBottomInsetPx(s);
      }
      return 64;
    },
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
      focusRouteOnMap(routeId, { toggle: true, fit: true, openMobileMap: true });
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
      } else if (s.selection.previewApartmentId) {
        renderMobileMapCard(null);
        store.update((st) => { st.selection.previewApartmentId = null; }, "mobilePreview");
      }
    },
  });

  function selectApartment(aptId, fromMap = false) {
    const apt = apartmentsById.get(aptId);
    if (!apt) return;
    const isMobile = window.innerWidth <= 960;
    const s = store.getState();

    // Flush any pending memo edits (including active IME draft) before switching away from another complex!
    if (s.selection.apartmentId && s.selection.apartmentId !== aptId) {
      flushMemoDraft(s.selection.apartmentId, true);
    }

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
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;">
        <div style="min-width:0;">
          <div style="font-size:15px;font-weight:600;">${escHtml(apt.name)}</div>
          <div style="font-size:12.5px;color:var(--text-secondary);margin-top:2px;">
            ${escHtml(getShortAreaLabel(apt.primaryArea))} · ${escHtml(apt.sizeText)} · ${com?.totalCommuteMin != null ? `출근 ${com.totalCommuteMin}분` : "정규 없음"}
          </div>
        </div>
        <div class="numeric" style="text-align:right;flex-shrink:0;">
          <div style="font-size:16px;font-weight:600;">${fin?.activePrice != null ? formatEok(fin.activePrice) : "미확인"}</div>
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

    // Fast path: 60fps GPU mobile sheet transition (zero dataset re-eval / zero map rebuild unless selection cleared!)
    if (reason === "mobileMode" && lastEvaluated) {
      const listPane = document.getElementById("listPane");
      const detailPane = document.getElementById("detailPane");
      if (!state.selection.apartmentId) {
        if (detailPane) {
          detailPane.classList.add("hidden");
          detailPane.innerHTML = "";
          delete detailPane.dataset.renderedAptId;
        }
        listPane?.classList.remove("hidden");
        const aptListEl = document.getElementById("aptList");
        if (aptListEl && (listDirty || aptListEl.children.length === 0)) {
          const relax =
            lastEvaluated.filtered.length === 0
              ? computeRelaxationSuggestions(apartments, SHUTTLE_ROUTES, LIVING_AREAS, state, searchIndex, memoIndex)
              : [];
          renderCompactList(aptListEl, lastEvaluated, state, relax);
          listDirty = false;
        }
      }
      const routeCardEl = document.getElementById("mapRouteCard");
      renderMapRouteCard(routeCardEl, SHUTTLE_ROUTES, state);
      const mapPaneEl = document.getElementById("mapPane");
      if (mapPaneEl) {
        mapPaneEl.classList.toggle(
          "has-bottom-card",
          Boolean(routeCardEl && !routeCardEl.classList.contains("hidden")) || Boolean(state.selection.previewApartmentId)
        );
      }
      if (mobileSheet) mobileSheet.sync(state);
      // Sync map layers if mobile mode switch cleared apartmentId OR previewApartmentId!
      const curSelKey = `${state.selection.apartmentId || ""}|${state.selection.previewApartmentId || ""}`;
      if (curSelKey !== lastRenderedMapSelectedKey) {
        renderMapWithTracking(state);
      }
      return;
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
      const routeCardEl = document.getElementById("mapRouteCard");
      renderMapRouteCard(routeCardEl, SHUTTLE_ROUTES, state);
      const mapPaneEl = document.getElementById("mapPane");
      if (mapPaneEl) {
        mapPaneEl.classList.toggle(
          "has-bottom-card",
          Boolean(routeCardEl && !routeCardEl.classList.contains("hidden")) || Boolean(state.selection.previewApartmentId)
        );
      }
      renderMapWithTracking(state);
      return;
    }

    // Fast path: favorite/compare toggle when NOT filtering by favoritesOnly -> patch only single row + detail buttons + marker!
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
          patchDetailHeaderActions(document.getElementById("detailPane"), apt, state);
        }
        renderCompareTray(document.getElementById("compareTray"), apartmentsById, state);
        renderMapWithTracking(state);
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
    lastEvaluated = evaluateDataset(apartments, SHUTTLE_ROUTES, LIVING_AREAS, state, searchIndex, null, memoIndex);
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

    // List vs Detail left pane toggle (persistent detail shell preserves memo textarea & IME across updates!)
    const listPane = document.getElementById("listPane");
    const detailPane = document.getElementById("detailPane");
    if (state.selection.apartmentId && apartmentsById.has(state.selection.apartmentId)) {
      listPane?.classList.add("hidden");
      detailPane?.classList.remove("hidden");
      // Dataset was re-evaluated while listPane was hidden -> mark listDirty so returning to list refreshes rows!
      listDirty = true;
      const selId = state.selection.apartmentId;
      renderDetailPane(detailPane, apartmentsById.get(selId), lastEvaluated, state, {
        reason,
        forceRebuild: reason === "memoImport",
        initialDraftText: memoDrafts.has(selId) ? memoDrafts.get(selId) : null,
      });
    } else {
      if (detailPane) {
        detailPane.classList.add("hidden");
        detailPane.innerHTML = "";
        delete detailPane.dataset.renderedAptId;
      }
      listPane?.classList.remove("hidden");
      const relax =
        lastEvaluated.filtered.length === 0
          ? computeRelaxationSuggestions(apartments, SHUTTLE_ROUTES, LIVING_AREAS, state, searchIndex, memoIndex)
          : [];
      renderCompactList(document.getElementById("aptList"), lastEvaluated, state, relax);
      listDirty = false;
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

    // Map metric buttons, route strip, route spotlight card & map layers
    document.querySelectorAll("#mapMetricSwitch .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.metric === state.map.metric);
    });
    document.querySelectorAll(".map-tile-switch .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tile === state.map.tile);
    });

    const stripEl = document.getElementById("mapRouteStrip");
    const routeCardEl = document.getElementById("mapRouteCard");
    renderMapRouteStrip(stripEl, SHUTTLE_ROUTES, state);
    renderMapRouteCard(routeCardEl, SHUTTLE_ROUTES, state);
    const mapPaneEl = document.getElementById("mapPane");
    if (mapPaneEl) {
      mapPaneEl.classList.toggle("has-route-strip", Boolean(stripEl && !stripEl.classList.contains("hidden")));
      const hasBottomCard =
        Boolean(routeCardEl && !routeCardEl.classList.contains("hidden")) ||
        Boolean(state.selection.previewApartmentId);
      mapPaneEl.classList.toggle("has-bottom-card", hasBottomCard);
    }

    const focusBanner = document.getElementById("mapFocusBanner");
    if (focusBanner) {
      // Replaced cleanly by #mapRouteStrip + #mapRouteCard
      focusBanner.classList.add("hidden");
    }

    document.getElementById("searchThisAreaBtn")?.classList.toggle("hidden", !state.map.boundsDirty);

    if (mobileSheet) mobileSheet.sync(state);

    mapCtrl.updateLegend(state.map.metric);
    renderMapWithTracking(state);
  }

  store.subscribe(renderAll);

  // 5. Helper actions
  function resetAllFilters(keepMapView = false) {
    flushMemoDraft(null, true);
    clearTimeout(searchDebounce);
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
      s.filters.onlyHasMemo = false;
      s.filters.includedRouteIds = new Set(SHUTTLE_ROUTES.map((r) => r.id));
      s.filters.bounds = null;
      s.filters.favoritesOnly = false;
      s.filters.explicitAptIds = null;
      s.filters.explicitAptLabel = "";
      s.selection.focusedRouteId = null;
      s.selection.focusedStopKey = null;
      s.selection.apartmentId = null;
      s.selection.previewApartmentId = null;
      if (!keepMapView) s.map.metric = "REAL_AVG";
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
    flushMemoDraft(null, true);
    document.getElementById(id)?.classList.remove("hidden");
  }

  function closeModal(id) {
    document.getElementById(id)?.classList.add("hidden");
    if (id === "syncModal") {
      importReadSeq++;
      pendingMemoImport = null;
    }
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

  function _isNullOrFiniteNum(v) {
    return v === null || v === undefined || (typeof v === "number" && Number.isFinite(v));
  }

  function _isOptionalBool(v) {
    return v === undefined || v === null || typeof v === "boolean";
  }

  function _isOptionalYmdDate(v) {
    return v === undefined || v === null || (typeof v === "string" && /^\d{4}\.\d{2}\.\d{2}$/.test(v.trim()));
  }

  function validateRemotePricesPayload(data) {
    if (!data || typeof data !== "object" || typeof data.apartments !== "object" || !data.apartments || Array.isArray(data.apartments)) {
      return false;
    }
    if (typeof data.updatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(data.updatedAt.trim())) {
      return false;
    }
    const keys = Object.keys(data.apartments);
    if (keys.length !== STATIC_APARTMENTS.length) return false;
    for (const base of STATIC_APARTMENTS) {
      const p = data.apartments[base.id];
      if (!p || typeof p !== "object" || Array.isArray(p)) return false;
      // Reject empty `{}` or `{name}`-only stubs — real payloads always contain core price fields!
      const hasCorePriceShape =
        "realPriceAvgEok" in p ||
        "askingMinEok" in p ||
        typeof p.realPriceLatestText === "string" ||
        typeof p.askingPriceText === "string";
      if (!hasCorePriceShape) return false;

      if (!_isNullOrFiniteNum(p.realPriceAvgEok)) return false;
      if (!_isNullOrFiniteNum(p.realPriceLatestEok)) return false;
      if (!_isNullOrFiniteNum(p.askingMinEok)) return false;
      if (!_isNullOrFiniteNum(p.leaseMinEok)) return false;
      if (!_isNullOrFiniteNum(p.realJeonseLatestEok)) return false;
      if (!_isNullOrFiniteNum(p.realJeonseAvgEok)) return false;
      if (!_isNullOrFiniteNum(p.jeonseRatioPct)) return false;
      if (
        p.jeonseRatioSource !== undefined &&
        p.jeonseRatioSource !== null &&
        p.jeonseRatioSource !== "molit_rent" &&
        p.jeonseRatioSource !== "naver_asking"
      ) {
        return false;
      }
      if (p.recentDeals !== undefined) {
        if (!Array.isArray(p.recentDeals)) return false;
        for (const d of p.recentDeals) {
          if (!d || typeof d !== "object" || typeof d.date !== "string" || typeof d.priceEok !== "number" || !Number.isFinite(d.priceEok)) {
            return false;
          }
        }
      }
      if (p.recentJeonseDeals !== undefined && p.recentJeonseDeals !== null) {
        if (!Array.isArray(p.recentJeonseDeals)) return false;
        for (const d of p.recentJeonseDeals) {
          if (!d || typeof d !== "object" || typeof d.priceEok !== "number" || !Number.isFinite(d.priceEok)) {
            return false;
          }
        }
      }
      if (p.priceAnalytics !== undefined && p.priceAnalytics !== null) {
        const pa = p.priceAnalytics;
        if (typeof pa !== "object" || Array.isArray(pa)) return false;
        if (!_isOptionalBool(pa.isNewHigh1y) || !_isOptionalBool(pa.analyticsComparable)) return false;
        if (
          !_isNullOrFiniteNum(pa.peak1yEok) ||
          !_isNullOrFiniteNum(pa.avg1yEok) ||
          !_isNullOrFiniteNum(pa.min1yEok) ||
          !_isNullOrFiniteNum(pa.vsPeakPct) ||
          !_isNullOrFiniteNum(pa.latestDeltaEok) ||
          !_isNullOrFiniteNum(pa.latest1yEok) ||
          !_isNullOrFiniteNum(pa.latest1yAreaM2) ||
          !_isNullOrFiniteNum(pa.analyticsAreaM2)
        ) {
          return false;
        }
        if (
          !_isOptionalYmdDate(pa.min1yDate) ||
          !_isOptionalYmdDate(pa.peak1yDate) ||
          !_isOptionalYmdDate(pa.latest1yDate) ||
          !_isOptionalYmdDate(pa.priorDealDate)
        ) {
          return false;
        }
        if (pa.monthlyTrend !== undefined) {
          if (!Array.isArray(pa.monthlyTrend)) return false;
          for (const pt of pa.monthlyTrend) {
            if (
              !pt ||
              typeof pt !== "object" ||
              typeof pt.ym !== "string" ||
              !/^\d{4}[.-](?:0[1-9]|1[0-2])$/.test(pt.ym.trim()) ||
              typeof pt.count !== "number" ||
              !Number.isFinite(pt.count) ||
              pt.count < 0 ||
              !_isNullOrFiniteNum(pt.avgEok) ||
              (pt.count > 0 && (typeof pt.avgEok !== "number" || pt.avgEok <= 0)) ||
              (pt.count === 0 && pt.avgEok !== null && pt.avgEok !== undefined)
            ) {
              return false;
            }
          }
        }
      }
      if (p.priceMeta !== undefined && p.priceMeta !== null) {
        const pm = p.priceMeta;
        if (typeof pm !== "object" || Array.isArray(pm)) return false;
        if (
          !_isOptionalBool(pm.dealAreaMatched) ||
          !_isOptionalBool(pm.analyticsComparable) ||
          !_isOptionalBool(pm.tradeWindowComplete) ||
          !_isOptionalBool(pm.rentWindowComplete) ||
          !_isOptionalBool(pm.jeonseAreaMatched) ||
          !_isOptionalBool(pm.askingAdjusted) ||
          !_isOptionalBool(pm.askingAreaVerified) ||
          !_isOptionalBool(pm.jeonseRatioComparable) ||
          !_isOptionalBool(pm.molitCodeResolved) ||
          !_isOptionalBool(pm.usedPreviousReal) ||
          !_isOptionalBool(pm.usedPreviousAsking) ||
          !_isOptionalBool(pm.usedPreviousJeonse) ||
          !_isNullOrFiniteNum(pm.analyticsAreaM2) ||
          !_isNullOrFiniteNum(pm.jeonseAreaM2) ||
          !_isNullOrFiniteNum(pm.askingRawMinEok) ||
          !_isNullOrFiniteNum(pm.askingRawMaxEok)
        ) {
          return false;
        }
      }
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
      if (e.isComposing || e.keyCode === 229 || isComposing) return;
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
        clearTimeout(searchDebounce);
        if (acHighlightIdx >= 0 && items[acHighlightIdx]) {
          items[acHighlightIdx].click();
        } else {
          flushMemoDraft(store.getState().selection.apartmentId, true);
          saveRecentSearch(searchInput.value);
          store.update((s) => {
            s.query = searchInput.value.trim();
            s.selection.apartmentId = null;
          }, "search");
          closeAutocomplete();
        }
      } else if (e.key === "Escape") {
        e.stopPropagation();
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
    clearTimeout(searchDebounce);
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
      clearTimeout(searchDebounce);
      flushMemoDraft(store.getState().selection.apartmentId, true);
      const q = acQueryBtn.dataset.acQuery;
      if (searchInput) searchInput.value = q;
      saveRecentSearch(q);
      store.update((s) => { s.query = q; s.selection.apartmentId = null; }, "search");
      closeAutocomplete();
      return;
    }
    const acAmbBtn = t.closest("[data-ac-ambiguous]");
    if (acAmbBtn && lastAcData && lastAcData.ambiguousSuggestions) {
      clearTimeout(searchDebounce);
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
      clearTimeout(searchDebounce);
      const type = acItem.dataset.acType;
      if (type === "area") {
        flushMemoDraft(store.getState().selection.apartmentId, true);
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
        flushMemoDraft(store.getState().selection.apartmentId, true);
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
        store.update((s) => { s.query = ""; }, "queryClear");
        focusRouteOnMap(rid, { toggle: false, fit: true, openMobileMap: true });
      } else if (type === "stop") {
        const rid = acItem.dataset.acId;
        const lat = parseFloat(acItem.dataset.lat);
        const lng = parseFloat(acItem.dataset.lng);
        const isMobile = window.innerWidth <= 960;
        if (isMobile) flushMemoDraft(store.getState().selection.apartmentId, true);
        store.update((s) => {
          s.filters.includedRouteIds.add(rid);
          s.selection.focusedRouteId = rid;
          s.selection.focusedStopKey = acItem.dataset.acStop;
          if (isMobile) {
            s.selection.apartmentId = null;
            s.mobileMode = "map";
          }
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
    if (t.closest("#menuSyncBtn") || t.closest("#detailMemoBackupBtn")) {
      document.getElementById("moreMenuPanel")?.classList.add("hidden");
      pendingMemoImport = null;
      openModal("syncModal");
      renderSyncModalInfo(store.getState());
      renderMemoBackupSection(store.getState(), null, "");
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
          s.filters.onlyHasMemo = false;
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
      store.update((s) => { s.openPopover = null; }, "popover");
      focusRouteOnMap(rid, { toggle: true, fit: true, openMobileMap: true });
      return;
    }
    const rSolo = t.closest("[data-route-solo]");
    if (rSolo) {
      const rid = rSolo.dataset.routeSolo;
      store.update((s) => { s.openPopover = null; }, "popover");
      focusRouteOnMap(rid, { toggle: false, fit: true, solo: true, openMobileMap: true });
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

    // Detail navigation, memo tags & tabs
    const memoTagBtn = t.closest("[data-memo-tag]");
    if (memoTagBtn) {
      const aptId = memoTagBtn.dataset.memoAptId;
      const tag = memoTagBtn.dataset.memoTag;
      if (aptId && tag) {
        const st = store.getState();
        const hasLocalEdit = dirtyMemoIds.has(aptId) || memoDrafts.has(aptId) || Boolean(memoComposing.get(aptId));
        // If user has NOT edited text locally, refresh latest disk text/tags first so another tab's text is never clobbered!
        let curMemo = Object.prototype.hasOwnProperty.call(st.memos, aptId) ? st.memos[aptId] : null;
        if (!hasLocalEdit && !st.memoStorageError) {
          const disk = readMemosFromDisk(validAptIdSet);
          if (disk.ok && disk.memos && Object.prototype.hasOwnProperty.call(disk.memos, aptId)) {
            curMemo = disk.memos[aptId];
            st.memos[aptId] = curMemo;
          }
        }
        const curTags = curMemo && Array.isArray(curMemo.tags) ? curMemo.tags.slice() : [];
        const exists = curTags.includes(tag);
        const nextTags = exists ? curTags.filter((x) => x !== tag) : [...curTags, tag];
        const liveText = hasLocalEdit
          ? getLiveMemoText(aptId)
          : curMemo && typeof curMemo.text === "string"
          ? curMemo.text
          : "";
        const ta = document.getElementById("detailMemoTextarea");
        if (!hasLocalEdit && ta && ta.dataset.memoAptId === aptId && ta.value !== liveText) {
          ta.value = liveText;
        }
        const detailPane = document.getElementById("detailPane");
        const nextTagSet = new Set(nextTags);
        detailPane?.querySelectorAll(`[data-memo-tag][data-memo-apt-id="${aptId}"]`).forEach((btn) => {
          const active = nextTagSet.has(btn.dataset.memoTag);
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-pressed", String(active));
        });
        commitMemo(aptId, liveText, nextTags);
      }
      return;
    }
    if (t.closest("#detailBackBtn")) {
      flushMemoDraft(store.getState().selection.apartmentId, true);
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
      flushMemoDraft(store.getState().selection.apartmentId, true);
      store.update((s) => { s.activeDetailTab = tabBtn.dataset.detailTab; }, "detailTab");
      return;
    }
    const dRouteFocus = t.closest("[data-detail-route-focus]");
    if (dRouteFocus) {
      const rid = dRouteFocus.dataset.detailRouteFocus;
      focusRouteOnMap(rid, { toggle: false, fit: true, openMobileMap: true });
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
      focusRouteOnMap(rid, { toggle: false, fit: true, openMobileMap: true });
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

    // Map overlays & Route Quick-Explore Strip / Spotlight Card
    const metBtn = t.closest("#mapMetricSwitch .seg-btn");
    if (metBtn) {
      const nextMetric = metBtn.dataset.metric;
      const isMobile = window.innerWidth <= 960;
      if (nextMetric === "ROUTES" && isMobile) {
        flushMemoDraft(store.getState().selection.apartmentId, true);
      }
      store.update((s) => {
        s.map.metric = nextMetric;
        if (nextMetric === "ROUTES") {
          s.map.showNetwork = true;
          if (isMobile) {
            s.selection.apartmentId = null;
            s.mobileMode = "map";
          }
        }
      }, "mapMetric");
      if (nextMetric === "ROUTES" && !store.getState().selection.focusedRouteId && mapCtrl.getZoom() > 13) {
        const activeRoutes = SHUTTLE_ROUTES.filter((r) => store.getState().filters.includedRouteIds.has(r.id));
        const pts = activeRoutes.flatMap((r) => (r.stops || []).map((st) => [st.lat, st.lng]));
        if (pts.length > 0) mapCtrl.fitPoints(pts, [36, 48], 13);
      }
      return;
    }
    const stripChip = t.closest("[data-route-strip-id]");
    if (stripChip) {
      const rid = stripChip.dataset.routeStripId;
      if (rid === "ALL") {
        store.update((s) => {
          s.selection.focusedRouteId = null;
          s.selection.focusedStopKey = null;
        }, "routeFocus");
        const activeRoutes = SHUTTLE_ROUTES.filter((r) => store.getState().filters.includedRouteIds.has(r.id));
        const pts = activeRoutes.flatMap((r) => (r.stops || []).map((st) => [st.lat, st.lng]));
        if (pts.length > 0) mapCtrl.fitPoints(pts, [36, 48], 13);
      } else {
        focusRouteOnMap(rid, { toggle: false, fit: true, openMobileMap: true });
      }
      return;
    }
    const stepRouteBtn = t.closest("[data-route-step]");
    if (stepRouteBtn) {
      stepFocusedRoute(Number(stepRouteBtn.dataset.routeStep));
      return;
    }
    const routeCardSolo = t.closest("[data-route-card-solo]");
    if (routeCardSolo) {
      const rid = routeCardSolo.dataset.routeCardSolo;
      const s = store.getState();
      const isSolo = s.filters.includedRouteIds.size === 1 && s.filters.includedRouteIds.has(rid);
      if (isSolo) {
        store.update((st) => {
          st.filters.includedRouteIds = new Set(SHUTTLE_ROUTES.map((r) => r.id));
          store.persistUserPrefs();
        }, "routeBatch");
        showToast("전체 18개 노선 표시로 복원했습니다.");
      } else {
        focusRouteOnMap(rid, { toggle: false, fit: true, solo: true, openMobileMap: true });
        showToast(`${rid} 노선 주변 단지만 표시합니다.`);
      }
      return;
    }
    if (t.closest("#routeCardCloseBtn") || t.closest("#mapFocusClearBtn")) {
      store.update((s) => {
        s.selection.focusedRouteId = null;
        s.selection.focusedStopKey = null;
      }, "routeFocus");
      return;
    }
    const stopChip = t.closest("[data-route-stop-key]");
    if (stopChip) {
      const stopKey = stopChip.dataset.routeStopKey;
      const lat = parseFloat(stopChip.dataset.lat);
      const lng = parseFloat(stopChip.dataset.lng);
      store.update((s) => {
        s.selection.focusedStopKey = stopKey;
      }, "stopJump");
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        mapCtrl.setViewProgrammatic(lat, lng, 16);
      }
      return;
    }
    const tileBtn = t.closest(".map-tile-switch .seg-btn");
    if (tileBtn) {
      store.update((s) => { s.map.tile = tileBtn.dataset.tile; }, "mapTile");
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

    // Mobile mode switch & mobile map card (60fps GPU slide without map resize flicker!)
    const mobBtn = t.closest(".mobile-mode-switch .seg-btn");
    if (mobBtn) {
      flushMemoDraft(store.getState().selection.apartmentId, true);
      renderMobileMapCard(null);
      store.update((s) => {
        s.mobileMode = mobBtn.dataset.mobileMode;
        s.selection.previewApartmentId = null;
        if (s.mobileMode !== "list") s.selection.apartmentId = null;
      }, "mobileMode");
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
      focusRouteOnMap(rid, { toggle: false, fit: true, openMobileMap: true });
      return;
    }

    // Sync modal & JSON memo backup actions
    if (t.closest("#exportMemosBtn")) {
      flushMemoDraft(null, true);
      const payload = buildMemoExportPayload(store.getState().memos);
      const jsonStr = JSON.stringify(payload, null, 2);
      const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `h3-apartment-memos-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("메모 JSON 백업 파일을 내보냈습니다.");
      return;
    }
    if (t.closest("#importMemosTriggerBtn")) {
      document.getElementById("importMemosFileInput")?.click();
      return;
    }
    if (t.closest("#cancelImportMemosBtn")) {
      importReadSeq++;
      pendingMemoImport = null;
      renderMemoBackupSection(store.getState(), null, "");
      return;
    }
    if (t.closest("#applyImportMemosBtn")) {
      if (!pendingMemoImport || !pendingMemoImport.ok) return;
      importReadSeq++;
      flushMemoDraft(null, true);
      const modeInput = document.querySelector('input[name="memoImportMode"]:checked');
      const mode = modeInput ? modeInput.value : "keep_existing";
      const st = store.getState();
      // Merge against latest disk state (preserving any other tab's memos) + apply pending local dirty edits first!
      const diskCheck = readMemosFromDisk(validAptIdSet);
      const baseMemos = diskCheck.ok && diskCheck.memos ? diskCheck.memos : cloneMemoMap(st.memos);
      for (const did of dirtyMemoIds) {
        if (Object.prototype.hasOwnProperty.call(st.memos, did)) baseMemos[did] = st.memos[did];
        else delete baseMemos[did];
      }
      const nextMemos = mergeImportedMemos(baseMemos, pendingMemoImport.entries, mode);

      // Compute exact count of added/modified complexes
      let appliedCount = 0;
      for (const k of Object.keys(nextMemos)) {
        const before = baseMemos[k] || null;
        const after = nextMemos[k];
        if (!before || before.text !== after.text || JSON.stringify(before.tags) !== JSON.stringify(after.tags)) {
          appliedCount++;
        }
      }

      const persistRes = persistMemos(nextMemos, { atomic: true });
      if (!persistRes.ok) {
        st.memoStorageError = persistRes.reason;
        renderMemoBackupSection(
          st,
          pendingMemoImport,
          "브라우저 저장에 실패하여 기존 메모를 유지했습니다. 저장 공간이나 권한을 확인해 주세요."
        );
        return;
      }
      st.memos = nextMemos;
      st.memoStorageError = null;
      dirtyMemoIds.clear();
      memoDrafts.clear();
      memoComposing.clear();
      for (const tid of memoTimers.values()) clearTimeout(tid);
      memoTimers.clear();
      memoIndex = buildMemoSearchIndex(nextMemos);
      pendingMemoImport = null;
      listDirty = true;
      renderAll(st, "memoImport");
      renderMemoBackupSection(st, null, "");
      showToast(
        appliedCount > 0
          ? `메모 백업 ${appliedCount}건을 반영했습니다.`
          : "기존 메모를 유지해 변경된 항목이 없습니다."
      );
      return;
    }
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
    } else if (t.id === "importMemosFileInput") {
      const seq = ++importReadSeq;
      const file = t.files && t.files[0];
      t.value = "";
      pendingMemoImport = null;
      renderMemoBackupSection(store.getState(), null, "");
      if (!file) return;
      if (file.size > APT_MEMO_MAX_IMPORT_BYTES) {
        renderMemoBackupSection(store.getState(), null, "파일 크기가 2MB 제한을 초과합니다.");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (seq !== importReadSeq) return;
        try {
          flushMemoDraft(null, true);
          const rawText = typeof reader.result === "string" ? reader.result : "";
          const checked = validateMemoImportPayload(rawText, validAptIdSet, store.getState().memos);
          if (!checked.ok) {
            pendingMemoImport = null;
            renderMemoBackupSection(store.getState(), null, checked.error || "백업 파일 검증에 실패했습니다.");
            return;
          }
          pendingMemoImport = { ...checked, fileName: file.name || "memos.json" };
          renderMemoBackupSection(store.getState(), pendingMemoImport, "");
        } catch (_) {
          pendingMemoImport = null;
          renderMemoBackupSection(store.getState(), null, "백업 파일 파싱 중 오류가 발생했습니다.");
        }
      };
      reader.onerror = () => {
        if (seq !== importReadSeq) return;
        pendingMemoImport = null;
        renderMemoBackupSection(store.getState(), null, "파일을 읽는 중 오류가 발생했습니다.");
      };
      reader.readAsText(file, "utf-8");
    }
  });

  // Cross-tab memo synchronization (merges other tabs' updates while preserving local dirty/composing drafts!)
  window.addEventListener("storage", (e) => {
    if (e.key !== APT_MEMO_STORAGE_KEY) return;
    const st = store.getState();
    const disk = readMemosFromDisk(validAptIdSet);
    if (!disk.ok || !disk.memos) return;

    const merged = disk.memos;
    // Preserve any locally dirty, buffered, or composing apartments without clobbering them!
    const protectedIds = new Set([...dirtyMemoIds, ...memoDrafts.keys()]);
    for (const pid of protectedIds) {
      if (Object.prototype.hasOwnProperty.call(st.memos, pid)) {
        merged[pid] = st.memos[pid];
      } else {
        delete merged[pid];
      }
    }
    st.memos = merged;
    memoIndex = buildMemoSearchIndex(merged);
    listDirty = true;

    const detailPane = document.getElementById("detailPane");
    const openAptId = st.selection.apartmentId;
    const activeTa = document.getElementById("detailMemoTextarea");
    const isEditingOpen = activeTa && document.activeElement === activeTa && activeTa.dataset.memoAptId === openAptId;
    if (openAptId && !isEditingOpen && !protectedIds.has(openAptId) && !memoComposing.get(openAptId)) {
      const m = Object.prototype.hasOwnProperty.call(merged, openAptId) ? merged[openAptId] : null;
      if (activeTa && activeTa.dataset.memoAptId === openAptId) {
        activeTa.value = m && typeof m.text === "string" ? m.text : "";
      }
      const tagSet = new Set(m && Array.isArray(m.tags) ? m.tags : []);
      detailPane?.querySelectorAll("[data-memo-tag]").forEach((btn) => {
        const active = tagSet.has(btn.dataset.memoTag);
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", String(active));
      });
      updateDetailMemoSummaryUi(detailPane, openAptId, m, hasAptMemo(m) ? "동기화됨" : "자동 저장", st.memoStorageError);
    }
    renderAll(st, "memoSync");
  });

  // Dedicated IME-safe memo textarea listeners (never triggers full detail re-render!)
  document.addEventListener("compositionstart", (e) => {
    const t = e.target;
    if (!t || t.id !== "detailMemoTextarea") return;
    const aptId = t.dataset.memoAptId;
    if (!aptId) return;
    dirtyMemoIds.add(aptId);
    memoComposing.set(aptId, true);
    const prevTimer = memoTimers.get(aptId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      memoTimers.delete(aptId);
    }
    const st = store.getState();
    const curMemo = Object.prototype.hasOwnProperty.call(st.memos, aptId) ? st.memos[aptId] : null;
    updateDetailMemoSummaryUi(document.getElementById("detailPane"), aptId, curMemo, "입력 중...", st.memoStorageError);
  });

  document.addEventListener("compositionend", (e) => {
    const t = e.target;
    if (!t || t.id !== "detailMemoTextarea") return;
    const aptId = t.dataset.memoAptId;
    if (!aptId) return;
    dirtyMemoIds.add(aptId);
    memoComposing.set(aptId, false);
    memoDrafts.set(aptId, t.value);
    scheduleMemoSave(aptId);
  });

  document.addEventListener("focusout", (e) => {
    const t = e.target;
    if (!t || t.id !== "detailMemoTextarea") return;
    const aptId = t.dataset.memoAptId;
    if (!aptId || memoComposing.get(aptId)) return;
    if (memoTimers.has(aptId) || memoDrafts.has(aptId)) {
      flushMemoDraft(aptId, false);
    } else if (!dirtyMemoIds.has(aptId)) {
      // Sync textarea with any cross-tab update that arrived while the clean textarea held focus!
      const st = store.getState();
      const curMemo = Object.prototype.hasOwnProperty.call(st.memos, aptId) ? st.memos[aptId] : null;
      const latestText = curMemo && typeof curMemo.text === "string" ? curMemo.text : "";
      if (t.value !== latestText) t.value = latestText;
      const tagSet = new Set(curMemo && Array.isArray(curMemo.tags) ? curMemo.tags : []);
      document.getElementById("detailPane")?.querySelectorAll(`[data-memo-tag][data-memo-apt-id="${aptId}"]`).forEach((btn) => {
        const active = tagSet.has(btn.dataset.memoTag);
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", String(active));
      });
    }
  });

  document.addEventListener("focusin", (e) => {
    const t = e.target;
    if (!t || t.id !== "detailMemoTextarea" || window.innerWidth > 960) return;
    setTimeout(() => {
      if (document.activeElement === t && typeof t.scrollIntoView === "function") {
        t.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }, 220);
  });

  window.addEventListener("pagehide", () => flushMemoDraft(null, true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushMemoDraft(null, true);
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
    } else if (t.id === "detailMemoTextarea") {
      const aptId = t.dataset.memoAptId;
      if (!aptId) return;
      dirtyMemoIds.add(aptId);
      memoDrafts.set(aptId, t.value);
      if (e.isComposing || memoComposing.get(aptId)) {
        const st = store.getState();
        const curMemo = Object.prototype.hasOwnProperty.call(st.memos, aptId) ? st.memos[aptId] : null;
        updateDetailMemoSummaryUi(document.getElementById("detailPane"), aptId, curMemo, "입력 중...", st.memoStorageError);
        return;
      }
      scheduleMemoSave(aptId);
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

  // 60fps GPU-Accelerated Mobile Bottom Sheet Physics Engine (1:1 Finger Tracking, Velocity Fling & Pull-Down)
  function createMobileSheetController() {
    const workspaceEl = document.getElementById("workspace");
    const panelEl = document.getElementById("leftPanel");
    const sheetBarEl = document.getElementById("mobileSheetBar");
    const scrimEl = document.getElementById("mobileSheetScrim");
    const listScrollEl = document.getElementById("aptList");
    if (!workspaceEl || !panelEl || !sheetBarEl) return null;

    let currentY = 0;
    let dragActive = false;
    let dragFromList = false;
    let dragModeLocked = null; // null | "sheet" | "scroll"
    let startX = 0;
    let startY = 0;
    let startSheetY = 0;
    let activePointerId = null;
    let rafId = null;
    let pendingY = null;
    let samples = []; // [{ y, t }] for fling velocity calculation

    function isMobileViewport() {
      return window.innerWidth <= 960;
    }

    function getMetrics() {
      const wsH = workspaceEl.clientHeight || Math.max(360, window.innerHeight - 94);
      const peekH = Math.max(54, sheetBarEl.offsetHeight || 62);
      const yList = 0;
      const ySplit = Math.round(wsH * 0.48);
      const yMap = Math.max(ySplit + 40, wsH - peekH);
      return { wsH, peekH, yList, ySplit, yMap };
    }

    function modeToY(mode, hasDetail, m) {
      if (hasDetail || mode === "list") return m.yList;
      if (mode === "map") return m.yMap;
      return m.ySplit;
    }

    function applyVisualY(yPx, m, isDragging) {
      currentY = yPx;
      panelEl.style.setProperty("--sheet-y", `${Math.round(yPx)}px`);
      panelEl.style.setProperty("--sheet-bottom-pad", `${Math.max(0, Math.round(yPx))}px`);
      if (m.peekH) {
        document.documentElement.style.setProperty("--sheet-peek-h", `${Math.round(m.peekH)}px`);
      }
      // Subtle backdrop scrim as sheet rises from split toward full list
      const scrimProgress =
        m.ySplit > 0 ? Math.max(0, Math.min(1, (m.ySplit - yPx) / m.ySplit)) : 0;
      if (scrimEl) {
        scrimEl.style.setProperty("--sheet-scrim", (scrimProgress * 0.85).toFixed(3));
        scrimEl.classList.toggle("is-dragging", Boolean(isDragging));
      }
    }

    function sync(state) {
      if (!isMobileViewport()) {
        panelEl.style.removeProperty("--sheet-y");
        panelEl.style.removeProperty("--sheet-bottom-pad");
        panelEl.classList.remove("is-dragging");
        if (scrimEl) scrimEl.style.removeProperty("--sheet-scrim");
        return;
      }
      if (dragActive) return;
      const m = getMetrics();
      const targetY = modeToY(state.mobileMode, Boolean(state.selection.apartmentId), m);
      applyVisualY(targetY, m, false);
    }

    function flushDragFrame() {
      rafId = null;
      if (pendingY === null) return;
      applyVisualY(pendingY, getMetrics(), true);
      pendingY = null;
    }

    function rubberBand(val, lo, hi) {
      if (val < lo) return lo + (val - lo) * 0.22;
      if (val > hi) return hi + (val - hi) * 0.22;
      return val;
    }

    function commitSnap(finalY, vyPxPerMs, totalMovePx, fromHandleTap) {
      const m = getMetrics();
      const st = store.getState();
      const hadDetail = Boolean(st.selection.apartmentId);
      const curMode = hadDetail ? "list" : st.mobileMode;
      const snaps = [
        { mode: "list", y: m.yList },
        { mode: "split", y: m.ySplit },
        { mode: "map", y: m.yMap },
      ];

      let nextMode = curMode;

      if (fromHandleTap && totalMovePx < 6) {
        // Quick tap on drag handle cycles smoothly: map -> split -> list -> split
        nextMode = curMode === "map" ? "split" : curMode === "split" ? "list" : "split";
      } else if (vyPxPerMs < -1.05) {
        nextMode = "list";
      } else if (vyPxPerMs > 1.05) {
        nextMode = "map";
      } else if (vyPxPerMs < -0.38) {
        nextMode = curMode === "map" ? "split" : "list";
      } else if (vyPxPerMs > 0.38) {
        nextMode = curMode === "list" ? "split" : "map";
      } else {
        // Nearest snap point by distance
        let best = snaps[0];
        let bestDist = Infinity;
        for (const sp of snaps) {
          const d = Math.abs(finalY - sp.y);
          if (d < bestDist) {
            bestDist = d;
            best = sp;
          }
        }
        nextMode = best.mode;
      }

      const targetY = modeToY(nextMode, hadDetail && nextMode === "list", m);
      panelEl.classList.remove("is-dragging");
      if (scrimEl) scrimEl.classList.remove("is-dragging");
      applyVisualY(targetY, m, false);

      if (nextMode !== st.mobileMode || (hadDetail && nextMode !== "list")) {
        if (hadDetail && nextMode !== "list") {
          flushMemoDraft(st.selection.apartmentId, true);
        }
        renderMobileMapCard(null);
        store.update((s) => {
          s.mobileMode = nextMode;
          s.selection.previewApartmentId = null;
          if (nextMode !== "list") s.selection.apartmentId = null;
        }, "mobileMode");
      }
    }

    function beginDrag(clientX, clientY, fromList, pointerId) {
      if (!isMobileViewport()) return;
      const m = getMetrics();
      const st = store.getState();
      dragActive = true;
      dragFromList = fromList;
      dragModeLocked = fromList ? null : "sheet";
      activePointerId = pointerId;
      startX = clientX;
      startY = clientY;
      startSheetY = modeToY(st.mobileMode, Boolean(st.selection.apartmentId), m);
      currentY = startSheetY;
      samples = [{ y: clientY, t: performance.now() }];
      if (!fromList) {
        panelEl.classList.add("is-dragging");
      }
    }

    function moveDrag(clientX, clientY, preventDefaultFn) {
      if (!dragActive) return;
      const dx = clientX - startX;
      const dy = clientY - startY;

      if (dragFromList && dragModeLocked === null) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        // Only hijack list scroll when pulling DOWN from very top of list
        if (Math.abs(dy) > Math.abs(dx) && dy > 0 && listScrollEl && listScrollEl.scrollTop <= 0) {
          dragModeLocked = "sheet";
          startY = clientY;
          panelEl.classList.add("is-dragging");
        } else {
          dragModeLocked = "scroll";
          dragActive = false;
          return;
        }
      }

      if (dragModeLocked !== "sheet") return;
      if (preventDefaultFn) preventDefaultFn();

      const m = getMetrics();
      const adjDy = clientY - startY;
      const nextY = rubberBand(startSheetY + adjDy, m.yList, m.yMap);
      const now = performance.now();
      samples.push({ y: clientY, t: now });
      while (samples.length > 2 && now - samples[0].t > 100) samples.shift();

      pendingY = nextY;
      if (rafId === null) {
        rafId = requestAnimationFrame(flushDragFrame);
      }
    }

    function endDrag(clientY, isHandleTap) {
      if (!dragActive) return;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
        if (pendingY !== null) {
          applyVisualY(pendingY, getMetrics(), true);
          pendingY = null;
        }
      }

      const wasSheet = dragModeLocked === "sheet";
      const totalMove = Math.abs(clientY - startY);
      let vy = 0;
      if (samples.length >= 2) {
        const first = samples[0];
        const last = samples[samples.length - 1];
        const dt = Math.max(12, last.t - first.t);
        vy = (last.y - first.y) / dt;
      }

      dragActive = false;
      dragFromList = false;
      dragModeLocked = null;
      activePointerId = null;

      if (wasSheet) {
        commitSnap(currentY, vy, totalMove, isHandleTap);
      } else {
        panelEl.classList.remove("is-dragging");
      }
    }

    // 1. Sheet bar pointer drag (works seamlessly for touch, stylus, and mouse!)
    sheetBarEl.addEventListener("pointerdown", (e) => {
      if (!isMobileViewport()) return;
      if (e.target.closest(".mobile-mode-switch") || e.target.closest("button")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      beginDrag(e.clientX, e.clientY, false, e.pointerId);
      try { sheetBarEl.setPointerCapture(e.pointerId); } catch (_) {}
    });

    sheetBarEl.addEventListener("pointermove", (e) => {
      if (!dragActive || e.pointerId !== activePointerId) return;
      moveDrag(e.clientX, e.clientY, () => e.preventDefault());
    });

    const finishSheetPointer = (e) => {
      if (!dragActive || e.pointerId !== activePointerId) return;
      try { sheetBarEl.releasePointerCapture(e.pointerId); } catch (_) {}
      const tappedBar = !e.target.closest(".mobile-mode-switch") && !e.target.closest("button");
      endDrag(e.clientY, tappedBar);
    };
    sheetBarEl.addEventListener("pointerup", finishSheetPointer);
    sheetBarEl.addEventListener("pointercancel", finishSheetPointer);

    // 2. Pull-down to collapse smoothly when #aptList is scrolled to very top
    if (listScrollEl) {
      let touchId = null;
      listScrollEl.addEventListener(
        "touchstart",
        (e) => {
          if (!isMobileViewport() || e.touches.length !== 1) return;
          if (listScrollEl.scrollTop > 2) return;
          const touch = e.touches[0];
          touchId = touch.identifier;
          beginDrag(touch.clientX, touch.clientY, true, touchId);
        },
        { passive: true }
      );
      listScrollEl.addEventListener(
        "touchmove",
        (e) => {
          if (!dragActive || !dragFromList) return;
          const touch = Array.from(e.touches).find((tc) => tc.identifier === touchId);
          if (!touch) return;
          moveDrag(touch.clientX, touch.clientY, () => {
            if (e.cancelable) e.preventDefault();
          });
        },
        { passive: false }
      );
      const finishListTouch = (e) => {
        if (!dragActive || !dragFromList) return;
        const touch = Array.from(e.changedTouches).find((tc) => tc.identifier === touchId);
        touchId = null;
        endDrag(touch ? touch.clientY : startY, false);
      };
      listScrollEl.addEventListener("touchend", finishListTouch, { passive: true });
      listScrollEl.addEventListener("touchcancel", finishListTouch, { passive: true });
    }

    // Re-sync pixel snap points cleanly on viewport/address-bar/compareTray resize
    const onViewportResize = () => sync(store.getState());
    window.addEventListener("resize", onViewportResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", onViewportResize);
    }
    if (typeof ResizeObserver !== "undefined") {
      const wsRo = new ResizeObserver(onViewportResize);
      wsRo.observe(workspaceEl);
    }

    return {
      sync,
      getMapBottomInsetPx(state) {
        if (!isMobileViewport()) return 0;
        const m = getMetrics();
        if (state.mobileMode === "split") {
          return Math.max(m.peekH, m.wsH - m.ySplit + 12);
        }
        if (state.mobileMode === "map") {
          return state.selection.focusedRouteId ? m.peekH + 124 : m.peekH + 16;
        }
        return m.peekH;
      },
    };
  }

  mobileSheet = createMobileSheetController();

  // Global keyboard shortcuts (strictly guarded against IME composition & all text inputs/textareas!)
  document.addEventListener("keydown", (e) => {
    const targetEl = e.target;
    const isTargetComposing =
      Boolean(e.isComposing) ||
      e.keyCode === 229 ||
      (targetEl === searchInput && isComposing) ||
      Boolean(
        targetEl &&
          targetEl.id === "detailMemoTextarea" &&
          memoComposing.get(targetEl.dataset.memoAptId)
      );
    if (e.defaultPrevented || isTargetComposing) return;

    const inField = Boolean(
      (targetEl && typeof targetEl.matches === "function" && targetEl.matches("input, textarea, select")) ||
        (targetEl && targetEl.isContentEditable)
    );
    if (inField) return;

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
        pendingMemoImport = null;
        return;
      }
      if (store.getState().openPopover) {
        store.update((s) => { s.openPopover = null; }, "popover");
        return;
      }
      if (store.getState().selection.apartmentId) {
        flushMemoDraft(store.getState().selection.apartmentId, true);
        store.update((s) => { s.selection.apartmentId = null; }, "selection");
        return;
      }
      if (store.getState().selection.focusedRouteId) {
        store.update((s) => { s.selection.focusedRouteId = null; }, "routeFocus");
        return;
      }
    }

    if (anyModalOpen) return;

    if ((e.key === "Enter" || e.key === " ") && targetEl && targetEl.matches && targetEl.matches("tr[data-table-apt]")) {
      e.preventDefault();
      selectApartment(targetEl.dataset.tableApt, false);
      setTimeout(() => mapCtrl.invalidate(), 100);
      return;
    }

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
  requestAnimationFrame(() => {
    if (mobileSheet) mobileSheet.sync(store.getState());
  });
  setTimeout(() => {
    mapCtrl.invalidate();
    if (mobileSheet) mobileSheet.sync(store.getState());
  }, 150);
  refreshRemotePrices(false);
})();
