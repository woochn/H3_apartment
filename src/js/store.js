// Centralized Reactive State Store (Single Source of Truth)
function createInitialState(routes) {
  const allRouteIds = routes.map((r) => r.id);
  const savedRoutes = safeStorage.getJson("H3_ENABLED_ROUTES", null);
  const includedRouteIds = new Set(
    Array.isArray(savedRoutes) && savedRoutes.length > 0
      ? savedRoutes.filter((id) => allRouteIds.includes(id))
      : allRouteIds
  );
  if (includedRouteIds.size === 0) allRouteIds.forEach((id) => includedRouteIds.add(id));

  const savedFavs = safeStorage.getJson("H3_FAV_APTS", []);
  const savedComp = safeStorage.getJson("H3_COMPARE_APTS", []);
  const savedRecent = safeStorage.getJson("H3_RECENT_SEARCHES", []);
  const validAptIdSet =
    typeof STATIC_APARTMENTS !== "undefined" && Array.isArray(STATIC_APARTMENTS)
      ? new Set(STATIC_APARTMENTS.map((a) => a.id))
      : null;
  const savedMemos = typeof loadMemos === "function" ? loadMemos(validAptIdSet) : Object.create(null);

  return {
    query: "",
    viewMode: "split", // "split" | "table"
    mobileMode: "split", // "map" | "split" | "list"
    activeDetailTab: "price", // "price" | "commute" | "finance" | "info"
    openPopover: null, // null | "priceBasis" | "price" | "size" | "commute" | "routes" | "parking" | "advanced"

    filters: {
      areas: [], // multi-select living area IDs (OR)
      priceBasis: "REAL_AVG", // "REAL_AVG" | "REAL_LATEST" | "ASKING_MIN"
      minPrice: null,
      maxPrice: null,
      maxPriceExclusive: false, // true for "5억대" -> [5, 6)
      sizeGroups: [], // ["20", "30", "40"]
      exactAreaM2: null, // e.g. 84 from "84㎡"
      minParking: null,
      minYear: null,
      maxYear: null,
      minHouseholds: null,
      maxWalkDistance: null, // null | 300 | 500 | 650
      maxWalkMinutes: null,
      maxCommuteMinutes: null,
      scheduleType: "regular", // "regular" | "all" | "shift"
      arrivalTarget: null, // null | "07:30" | "08:00" | "08:30" | "09:00" | "09:30"
      arrivalWindowMin: 30, // e.g., 08:30 -> 08:00~08:30
      maxJeonseGap: null,
      maxNeededFund: null,
      onlyHasRealPrice: false,
      onlyHasAsking: false,
      onlyHasJeonse: false,
      onlyAreaMatched: false,
      onlyAskBelowReal: false,
      onlyHasMemo: false,
      includedRouteIds,
      routeTypeQuick: "ALL", // UI tab in route panel: "ALL" | "LOCAL" | "COMMUTE"
      bounds: null, // { south, west, north, east } | null
      favoritesOnly: false,
      explicitAptIds: null, // Set/Array for exact subset selections (e.g. shuttle-linked adjacent)
      explicitAptLabel: "",
    },

    sortKey: "COMMUTE_ASC",
    sortDir: "asc",

    selection: {
      apartmentId: null,
      previewApartmentId: null, // Mobile map-only bottom mini-card preview (separate from full detail!)
      hoveredApartmentId: null,
      focusedRouteId: null, // temporary spotlight (does NOT destroy includedRouteIds!)
      hoveredRouteId: null,
      focusedStopKey: null,
      filterBypassedAptId: null,
    },

    map: {
      metric: "REAL_AVG", // "REAL_AVG" | "ASKING_MIN" | "COMMUTE" | "SPREAD"
      tile: "google_m", // "google_m" | "google_s" | "osm"
      showNetwork: true, // muted background shuttle network ON by default
      showAllStops: false, // stops shown for focused route or zoom >= 15 by default
      showSelectedRadius: true, // radius circle only on selected stop/complex
      boundsDirty: false, // show "이 지역에서 다시 검색" button
    },

    favorites: new Set(Array.isArray(savedFavs) ? savedFavs : []),
    compareIds: Array.isArray(savedComp) ? savedComp.slice(0, 4) : [],
    recentSearches: Array.isArray(savedRecent) ? savedRecent.slice(0, 10) : [],
    memos: savedMemos,
    memoStorageError: null,
    cashEok: 1.5,
    walkBufferMin: 3, // boarding buffer minutes for door-to-door timeline

    dataStatus: {
      source: "embedded", // "embedded" | "remote" | "fallback"
      updatedAt: "",
      remoteError: null,
      hasPrevCachedItems: false,
    },
  };
}

function createStore(initialState) {
  let state = initialState;
  const listeners = new Set();

  return {
    getState() {
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    notify(reason = "update") {
      for (const fn of listeners) fn(state, reason);
    },
    update(mutator, reason = "update") {
      mutator(state);
      this.notify(reason);
    },
    persistUserPrefs() {
      safeStorage.setJson("H3_FAV_APTS", Array.from(state.favorites));
      safeStorage.setJson("H3_COMPARE_APTS", state.compareIds);
      safeStorage.setJson("H3_ENABLED_ROUTES", Array.from(state.filters.includedRouteIds));
      safeStorage.setJson("H3_RECENT_SEARCHES", state.recentSearches.slice(0, 10));
    },
  };
}
