// Leaflet Map Engine: Real Road-Snapped Routes, Direction Arrows, Route Badges, Marker Diff Cache & 4-Tier Clustering
const TILE_CONFIGS = {
  google_m: {
    url: "https://mt1.google.com/vt/lyrs=m&hl=ko&x={x}&y={y}&z={z}",
    attribution: "&copy; Google Maps",
  },
  google_s: {
    url: "https://mt1.google.com/vt/lyrs=y&hl=ko&x={x}&y={y}&z={z}",
    attribution: "&copy; Google Satellite",
  },
  osm: {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap",
  },
};

function getRoutePathLatLngs(route) {
  if (Array.isArray(route.roadPath) && route.roadPath.length >= 2) {
    return route.roadPath;
  }
  return (route.stops || []).map((s) => [s.lat, s.lng]);
}

function getShortStopName(name) {
  return String(name || "")
    .replace(/\([^)]*버스정류장[^)]*\)/g, "")
    .replace(/\(횡단보도\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getShortRouteLabel(route) {
  return String(route.name || "")
    .replace(/^\([^)]+\)\s*/, "")
    .replace(/_H[123](?:-H[123]|\/H[123])?.*$/i, "")
    .replace(/_K1-H3$/i, "")
    .trim();
}

function computeSegmentBearingDeg(p1, p2) {
  const latMid = ((p1[0] + p2[0]) / 2) * (Math.PI / 180);
  const dx = (p2[1] - p1[1]) * Math.cos(latMid);
  const dy = p2[0] - p1[0];
  // CSS rotate(0deg) points right (East); SVG arrow points right -> rotate(-atan2(dy, dx))
  return (-Math.atan2(dy, dx) * 180) / Math.PI;
}

function sampleRouteArrows(latlngs, count = 4) {
  if (!latlngs || latlngs.length < 2) return [];
  const cum = [0];
  for (let i = 1; i < latlngs.length; i++) {
    const d = getDistanceMeters(latlngs[i - 1][0], latlngs[i - 1][1], latlngs[i][0], latlngs[i][1]);
    cum.push(cum[i - 1] + d);
  }
  const total = cum[cum.length - 1];
  if (total < 600) return [];

  const targetCount = Math.max(2, Math.min(count, Math.round(total / 2200) + 1));
  const arrows = [];
  for (let k = 1; k <= targetCount; k++) {
    const targetD = (total * k) / (targetCount + 1);
    let idx = 1;
    while (idx < cum.length - 1 && cum[idx] < targetD) idx++;
    const segLen = Math.max(1e-6, cum[idx] - cum[idx - 1]);
    const t = Math.max(0, Math.min(1, (targetD - cum[idx - 1]) / segLen));
    const p1 = latlngs[idx - 1];
    const p2 = latlngs[idx];
    const lat = p1[0] + (p2[0] - p1[0]) * t;
    const lng = p1[1] + (p2[1] - p1[1]) * t;
    arrows.push({ lat, lng, deg: computeSegmentBearingDeg(p1, p2) });
  }
  return arrows;
}

function createMapController(containerId, callbacks) {
  let map = null;
  let tileLayer = null;
  let currentTile = "google_m";
  let isProgrammaticMove = false;
  let routeHoverTimer = null;

  // Dedicated layers
  let bgNetworkGroup = null;
  let spotlightRouteGroup = null;
  let routeDecorGroup = null; // Direction arrows & Route ID map badges
  let stopsGroup = null;
  let radiusGroup = null;
  let landmarksGroup = null;
  let markerGroup = null;
  let clusterGroup = null;

  // Marker cache for diff-only updates (zero full rebuild on fav/compare/sort!)
  const markerCache = new Map(); // aptId -> { marker, signature, visible }
  let lastZoomTier = null;
  let lastRenderPayload = null;

  function getZoomTier(zoom) {
    if (zoom <= 12) return 1; // Cluster bubbles
    if (zoom <= 14) return 2; // Price pills + dense-overlap cluster
    if (zoom <= 16) return 3; // Price + commute pills + stop markers
    return 4; // Complex name + price + walk connector + selected stop radius
  }

  function getBottomPaddingPx() {
    if (callbacks.getMapBottomInsetPx) {
      return Math.max(0, Number(callbacks.getMapBottomInsetPx()) || 0);
    }
    return 0;
  }

  function init(embedded) {
    const el = document.getElementById(containerId);
    if (!el) return false;
    if (typeof window.L === "undefined") {
      el.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:center;height:100%;padding:24px;text-align:center;color:#4B5B70;">지도를 불러오지 못했습니다. 좌측 목록과 비교표에서 모든 단지를 정상적으로 검색·비교할 수 있습니다.</div>';
      return false;
    }

    map = L.map(containerId, {
      center: [37.248, 127.052],
      zoom: 12,
      minZoom: 11,
      maxZoom: 19,
      zoomControl: false,
      scrollWheelZoom: !embedded,
    });

    if (embedded) {
      map.on("click", () => map.scrollWheelZoom.enable());
      map.on("mouseout", () => map.scrollWheelZoom.disable());
    }

    L.control.zoom({ position: "bottomleft" }).addTo(map);

    // Custom panes: dedicated opacity pane for background network + crisp spotlight pane above
    const bgPane = map.createPane("shuttleBgPane");
    bgPane.style.zIndex = 360;
    bgPane.style.opacity = "0.62";

    const spotPane = map.createPane("shuttleSpotPane");
    spotPane.style.zIndex = 395;

    bgNetworkGroup = L.layerGroup().addTo(map);
    radiusGroup = L.layerGroup().addTo(map);
    spotlightRouteGroup = L.layerGroup().addTo(map);
    routeDecorGroup = L.layerGroup().addTo(map);
    stopsGroup = L.layerGroup().addTo(map);
    landmarksGroup = L.layerGroup().addTo(map);
    markerGroup = L.layerGroup().addTo(map);
    clusterGroup = L.layerGroup().addTo(map);

    setTile("google_m");
    renderLandmarks();

    map.on("zoomend", () => {
      if (lastRenderPayload) {
        syncMarkers(lastRenderPayload, true);
        syncStopsAndRadius(lastRenderPayload);
      }
      if (!isProgrammaticMove && callbacks.onUserMoveEnd) {
        callbacks.onUserMoveEnd(getBoundsObj());
      }
    });

    map.on("moveend", () => {
      if (isProgrammaticMove) {
        isProgrammaticMove = false;
        return;
      }
      if (lastRenderPayload && getZoomTier(map.getZoom()) <= 2) {
        syncMarkers(lastRenderPayload, true);
      }
      if (callbacks.onUserMoveEnd) {
        callbacks.onUserMoveEnd(getBoundsObj());
      }
    });

    map.on("click", () => {
      if (callbacks.onMapBlankClick) callbacks.onMapBlankClick();
    });

    lastZoomTier = getZoomTier(map.getZoom());
    return true;
  }

  function setTile(tileKey) {
    if (!map || !TILE_CONFIGS[tileKey]) return;
    if (tileLayer) map.removeLayer(tileLayer);
    currentTile = tileKey;
    const cfg = TILE_CONFIGS[tileKey];
    tileLayer = L.tileLayer(cfg.url, { maxZoom: 19, attribution: cfg.attribution }).addTo(map);
  }

  function renderLandmarks() {
    if (!landmarksGroup) return;
    landmarksGroup.clearLayers();

    if (typeof H3_CAMPUS !== "undefined") {
      const h3Icon = L.divIcon({
        className: "",
        html: `<div class="campus-pin">H3 화성캠퍼스</div>`,
        iconAnchor: [58, 15],
      });
      L.marker([H3_CAMPUS.lat, H3_CAMPUS.lng], { icon: h3Icon, zIndexOffset: 950 })
        .bindPopup(`<strong>${escHtml(H3_CAMPUS.name)}</strong><div style="margin-top:4px;color:#4B5B70;">모든 셔틀 노선의 기준 종점</div>`)
        .addTo(landmarksGroup);
    }

    (typeof SUBWAY_STATIONS !== "undefined" ? SUBWAY_STATIONS : []).forEach((st) => {
      const shortNm = st.name.split(" ")[0];
      const icon = L.divIcon({
        className: "",
        html: `<div class="subway-pin">${escHtml(shortNm)}</div>`,
        iconAnchor: [28, 12],
      });
      L.marker([st.lat, st.lng], { icon, zIndexOffset: 400 })
        .bindPopup(`<strong>${escHtml(st.name)}</strong>`)
        .addTo(landmarksGroup);
    });
  }

  function getBoundsObj() {
    if (!map) return null;
    const b = map.getBounds();
    return {
      south: b.getSouth(),
      west: b.getWest(),
      north: b.getNorth(),
      east: b.getEast(),
    };
  }

  function invalidate() {
    if (map) map.invalidateSize({ animate: false });
  }

  function setViewProgrammatic(lat, lng, zoom) {
    if (!map) return;
    isProgrammaticMove = true;
    const bottomPad = getBottomPaddingPx();
    if (bottomPad > 40) {
      const targetPt = map.project([lat, lng], zoom);
      const shifted = map.unproject([targetPt.x, targetPt.y + bottomPad * 0.45], zoom);
      map.setView(shifted, zoom, { animate: true });
    } else {
      map.setView([lat, lng], zoom, { animate: true });
    }
    setTimeout(() => { isProgrammaticMove = false; }, 420);
  }

  function panToIfNeeded(lat, lng, minZoom = 15) {
    if (!map) return;
    const curZoom = map.getZoom();
    const nextZoom = Math.max(curZoom, minZoom);
    const bottomPad = getBottomPaddingPx();
    const targetLatLng = L.latLng(lat, lng);

    if (bottomPad > 40) {
      setViewProgrammatic(lat, lng, nextZoom);
      return;
    }

    const inBounds = map.getBounds().pad(-0.12).contains(targetLatLng);
    isProgrammaticMove = true;
    if (!inBounds || curZoom < minZoom) {
      map.setView(targetLatLng, nextZoom, { animate: true });
    }
    setTimeout(() => { isProgrammaticMove = false; }, 420);
  }

  function fitPoints(points, padding = [44, 44], maxZoom = 16) {
    if (!map || !points || points.length === 0) return;
    isProgrammaticMove = true;
    const bottomPad = getBottomPaddingPx();
    const padTL = [padding[0] || 44, (padding[1] || 44) + 24];
    const padBR = [padding[0] || 44, (padding[1] || 44) + bottomPad];

    if (points.length === 1) {
      setViewProgrammatic(points[0][0], points[0][1], Math.min(maxZoom, 15));
      return;
    }
    map.fitBounds(L.latLngBounds(points), {
      paddingTopLeft: padTL,
      paddingBottomRight: padBR,
      maxZoom,
      animate: true,
    });
    setTimeout(() => { isProgrammaticMove = false; }, 460);
  }

  function addDirectionArrows(latlngs, color, count) {
    const arrows = sampleRouteArrows(latlngs, count);
    arrows.forEach((ar) => {
      const icon = L.divIcon({
        className: "",
        html: `<div class="route-dir-arrow" style="transform:rotate(${ar.deg.toFixed(1)}deg)"><svg viewBox="0 0 16 16" fill="none"><path d="M3.5 3.5L12.5 8L3.5 12.5L5.8 8L3.5 3.5Z" fill="${escHtml(color)}" stroke="#FFFFFF" stroke-width="1.5" stroke-linejoin="round"/></svg></div>`,
        iconSize: [18, 18],
        iconAnchor: [9, 9],
      });
      L.marker([ar.lat, ar.lng], {
        icon,
        interactive: false,
        zIndexOffset: 540,
      }).addTo(routeDecorGroup);
    });
  }

  function addRouteIdBadge(route, latlngs, isFocused, showName) {
    if (!latlngs || latlngs.length === 0) return;
    // Place badge at start stop (or slight offset) so each route's origin is unmistakably labeled
    const anchorIdx = isFocused ? 0 : Math.min(Math.floor(latlngs.length * 0.12), latlngs.length - 1);
    const pt = latlngs[anchorIdx];
    const shortNm = showName ? ` ${getShortRouteLabel(route)}` : "";
    const bg = route.color || "#1D4ED8";
    const fg = getContrastInk(bg);
    const icon = L.divIcon({
      className: "",
      html: `<div class="route-id-map-badge ${isFocused ? "is-focused" : ""}" style="background:${escHtml(bg)};color:${fg}">${escHtml(route.id)}${escHtml(shortNm)}</div>`,
      iconAnchor: [isFocused ? 36 : 16, 12],
    });
    const m = L.marker(pt, {
      icon,
      zIndexOffset: isFocused ? 860 : 520,
    }).addTo(routeDecorGroup);
    m.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      if (callbacks.onRouteClick) callbacks.onRouteClick(route.id);
    });
  }

  function syncRoutes(payload) {
    if (!map) return;
    const { state, routes, evaluated } = payload;
    bgNetworkGroup.clearLayers();
    spotlightRouteGroup.clearLayers();
    routeDecorGroup.clearLayers();

    const activeRouteIds = state.filters.includedRouteIds;
    const isRouteExplore = state.map.metric === "ROUTES";
    const selectedApt = state.selection.apartmentId
      ? evaluated.commuteById.get(state.selection.apartmentId)
      : null;

    // Determine spotlighted route IDs
    const spotlightIds = new Set();
    if (state.selection.focusedRouteId) spotlightIds.add(state.selection.focusedRouteId);
    if (state.selection.hoveredRouteId) spotlightIds.add(state.selection.hoveredRouteId);
    if (selectedApt && selectedApt.displayStop && !state.selection.focusedRouteId) {
      spotlightIds.add(selectedApt.displayStop.routeId);
    }

    const hasSpotlight = spotlightIds.size > 0;
    const bgPane = map.getPane("shuttleBgPane");
    if (bgPane) {
      if (isRouteExplore) {
        bgPane.style.opacity = hasSpotlight ? "0.24" : "0.88";
      } else {
        bgPane.style.opacity = hasSpotlight ? "0.18" : "0.64";
      }
    }

    // 1. Background shuttle network: true route colors along real roadPath + wide touch hit-area!
    if (state.map.showNetwork || isRouteExplore) {
      routes.forEach((route) => {
        if (!activeRouteIds.has(route.id)) return;
        if (spotlightIds.has(route.id)) return;
        const latlngs = getRoutePathLatLngs(route);
        if (latlngs.length < 2) return;

        const isLocal = route.type === "LOCAL";
        const routeColor = route.color || (isLocal ? "#2563EB" : "#6366F1");

        if (isRouteExplore) {
          // Crisp white halo underneath in Route Explore mode so overlapping road corridors stay distinct
          L.polyline(latlngs, {
            pane: "shuttleBgPane",
            color: "#FFFFFF",
            weight: isLocal ? 5.6 : 4.6,
            opacity: 0.9,
            lineCap: "round",
            lineJoin: "round",
            interactive: false,
          }).addTo(bgNetworkGroup);
        }

        L.polyline(latlngs, {
          pane: "shuttleBgPane",
          color: routeColor,
          weight: isRouteExplore ? (isLocal ? 3.5 : 2.8) : isLocal ? 2.8 : 2.2,
          opacity: isRouteExplore ? 0.94 : isLocal ? 0.85 : 0.72,
          lineCap: "round",
          lineJoin: "round",
          interactive: false,
        }).addTo(bgNetworkGroup);

        // Wide invisible touch/click target (16px) so mobile fingers can tap any route effortlessly
        const hitLine = L.polyline(latlngs, {
          pane: "shuttleBgPane",
          color: routeColor,
          weight: 16,
          opacity: 0,
          lineCap: "round",
          lineJoin: "round",
        }).addTo(bgNetworkGroup);

        hitLine.bindTooltip(
          `<strong>${escHtml(route.id)} ${escHtml(getShortRouteLabel(route))}</strong>${route.roadDistKm ? ` · ${route.roadDistKm}km` : ""}<br/>${escHtml(route.scheduleNote || "")}`,
          { sticky: true }
        );

        hitLine.on("mouseover", () => {
          clearTimeout(routeHoverTimer);
          routeHoverTimer = setTimeout(() => {
            if (callbacks.onRouteHover) callbacks.onRouteHover(route.id);
          }, 120);
        });
        hitLine.on("mouseout", () => {
          clearTimeout(routeHoverTimer);
          if (callbacks.onRouteHover) callbacks.onRouteHover(null);
        });
        hitLine.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          if (callbacks.onRouteClick) callbacks.onRouteClick(route.id);
        });

        // In Route Explore mode (with no single route focused), show Route ID badges at each origin
        if (isRouteExplore && !hasSpotlight) {
          addRouteIdBadge(route, latlngs, false, false);
        }
      });
    }

    // 2. Spotlighted route(s): thick white halo + vivid roadPath + directional arrows + route badge!
    routes.forEach((route) => {
      if (!spotlightIds.has(route.id)) return;
      const latlngs = getRoutePathLatLngs(route);
      if (latlngs.length < 2) return;
      const routeColor = route.color || "#2563EB";

      L.polyline(latlngs, {
        pane: "shuttleSpotPane",
        color: "#FFFFFF",
        weight: 9,
        opacity: 0.94,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(spotlightRouteGroup);

      const vivid = L.polyline(latlngs, {
        pane: "shuttleSpotPane",
        color: routeColor,
        weight: 5,
        opacity: 0.98,
        lineCap: "round",
        lineJoin: "round",
      }).addTo(spotlightRouteGroup);

      vivid.bindTooltip(
        `<strong>${escHtml(route.id)} ${escHtml(route.name.replace(/^\([^)]+\)\s*/, ""))}</strong>${route.roadDistKm ? ` · 약 ${route.roadDistKm}km` : ""}<br/>${escHtml(route.scheduleNote || "")}`,
        { sticky: true }
      );
      vivid.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        if (callbacks.onRouteClick) callbacks.onRouteClick(route.id);
      });

      // Directional flow arrows toward H3
      addDirectionArrows(latlngs, routeColor, 5);
    });
  }

  function syncStopsAndRadius(payload) {
    if (!map) return;
    const { state, uniqueStops, apartmentsById, evaluated } = payload;
    stopsGroup.clearLayers();
    radiusGroup.clearLayers();

    const zoom = map.getZoom();
    const activeRouteIds = state.filters.includedRouteIds;
    const isRouteExplore = state.map.metric === "ROUTES";
    const focusedRouteId = state.selection.focusedRouteId || state.selection.hoveredRouteId;
    const selectedApt = state.selection.apartmentId
      ? apartmentsById.get(state.selection.apartmentId)
      : null;
    const selectedCommute = selectedApt ? evaluated.commuteById.get(selectedApt.id) : null;
    const selectedStopKey =
      state.selection.focusedStopKey ||
      (selectedCommute && selectedCommute.displayStop ? selectedCommute.displayStop.stopKey : null);

    // Draw dashed straight-line walk connector & selected stop radius
    if (selectedApt && selectedCommute && selectedCommute.displayStop) {
      const ds = selectedCommute.displayStop;
      L.polyline(
        [
          [selectedApt.lat, selectedApt.lng],
          [ds.stopLat, ds.stopLng],
        ],
        {
          color: "#2563EB",
          weight: 2.2,
          dashArray: "5, 5",
          opacity: 0.85,
          interactive: false,
        }
      ).addTo(radiusGroup);

      if (state.map.showSelectedRadius) {
        const rad = state.filters.maxWalkDistance || 500;
        L.circle([ds.stopLat, ds.stopLng], {
          radius: rad,
          color: ds.routeColor || "#2563EB",
          weight: 1.4,
          dashArray: "4, 4",
          fillColor: ds.routeColor || "#2563EB",
          fillOpacity: 0.08,
          interactive: false,
        }).addTo(radiusGroup);
      }
    } else if (state.selection.focusedStopKey && state.map.showSelectedRadius) {
      // Focused stop from Route Spotlight Card -> show walking catchment radius around that stop!
      const matchedStop = uniqueStops.find((u) => u.key === state.selection.focusedStopKey);
      if (matchedStop) {
        const focusedEn =
          (focusedRouteId && matchedStop.entries.find((e) => e.routeId === focusedRouteId)) ||
          matchedStop.entries[0];
        const rad = state.filters.maxWalkDistance || 500;
        L.circle([matchedStop.lat, matchedStop.lng], {
          radius: rad,
          color: (focusedEn && focusedEn.color) || "#2563EB",
          weight: 1.6,
          dashArray: "4, 4",
          fillColor: (focusedEn && focusedEn.color) || "#2563EB",
          fillOpacity: 0.09,
          interactive: false,
        }).addTo(radiusGroup);
      }
    }

    const showDetailedStops = Boolean(focusedRouteId) || state.map.showAllStops || zoom >= 15;
    if (!showDetailedStops && !selectedStopKey) return;

    // Collision guard for stop name labels when a route is spotlighted
    const placedLabelPts = [];
    const focusedRouteObj = focusedRouteId
      ? payload.routes.find((r) => r.id === focusedRouteId)
      : null;
    const maxStopNo = focusedRouteObj ? (focusedRouteObj.stops || []).length : 0;

    uniqueStops.forEach((uStop) => {
      const activeEntries = uStop.entries.filter((e) => activeRouteIds.has(e.routeId));
      if (activeEntries.length === 0) return;

      const focusedEntry = focusedRouteId
        ? activeEntries.find((e) => e.routeId === focusedRouteId)
        : null;
      const isSelectedStop = uStop.key === selectedStopKey;
      const showProminent = Boolean(focusedEntry || isSelectedStop || state.map.showAllStops);

      if (!showProminent && zoom < 15) return;

      const badgeColor = (focusedEntry || activeEntries[0]).color || "#2563EB";
      const labelNum = focusedEntry
        ? String(focusedEntry.stopNo)
        : activeEntries.length > 1
        ? `${activeEntries.length}`
        : String(activeEntries[0].stopNo);

      let icon = null;
      if (focusedEntry) {
        const isEndpoint = focusedEntry.stopNo === 1 || focusedEntry.stopNo === maxStopNo;
        const pt = map.latLngToContainerPoint([uStop.lat, uStop.lng]);
        const minSpacing = zoom >= 14 ? 68 : 96;
        const tooClose = placedLabelPts.some(
          (p) => Math.abs(p.x - pt.x) < minSpacing && Math.abs(p.y - pt.y) < 26
        );
        const showLabelText = isEndpoint || isSelectedStop || (!tooClose && (zoom >= 13 || isRouteExplore));

        if (showLabelText) {
          placedLabelPts.push(pt);
          const shortNm = getShortStopName(focusedEntry.stopName || uStop.primaryName);
          const prefix = focusedEntry.stopNo === 1 ? "시점 · " : "";
          icon = L.divIcon({
            className: "",
            html: `<div class="stop-marker-labeled ${isEndpoint ? "is-endpoint" : ""}" style="--stop-color:${escHtml(badgeColor)}"><span class="stop-marker-num">${escHtml(labelNum)}</span><span class="stop-marker-name">${escHtml(prefix + shortNm)}</span></div>`,
            iconAnchor: [14, 12],
          });
        } else {
          icon = L.divIcon({
            className: "",
            html: `<div class="stop-marker-pin" style="background:${escHtml(badgeColor)}">${escHtml(labelNum)}</div>`,
            iconAnchor: [11, 11],
          });
        }
      } else if (showProminent) {
        icon = L.divIcon({
          className: "",
          html: `<div class="stop-marker-pin" style="background:${escHtml(badgeColor)}">${escHtml(labelNum)}</div>`,
          iconAnchor: [11, 11],
        });
      } else {
        icon = L.divIcon({
          className: "",
          html: `<div class="stop-marker-dot"></div>`,
          iconAnchor: [5, 5],
        });
      }

      const isFocusedEndpoint = Boolean(
        focusedEntry && (focusedEntry.stopNo === 1 || focusedEntry.stopNo === maxStopNo)
      );
      const marker = L.marker([uStop.lat, uStop.lng], {
        icon,
        zIndexOffset: isSelectedStop ? 820 : isFocusedEndpoint ? 760 : focusedEntry ? 650 : 300,
      }).addTo(stopsGroup);

      // Lazy popup on click (honors active scheduleType & per-departure stop scopes!)
      marker.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        const curState = lastRenderPayload ? lastRenderPayload.state : state;
        const schType = curState.filters.scheduleType || "regular";
        const rowsHtml = activeEntries
          .map((en) => {
            const matchedDeps = getRouteDeparturesBySchedule(en.route, schType, en.stopNo);
            const fallbackDeps =
              matchedDeps.length > 0
                ? matchedDeps
                : getRouteDeparturesBySchedule(en.route, "all", en.stopNo);
            const passTimes = fallbackDeps.map((d) => addMinutesToTime(d.dep, en.elapsedMin));
            const preview =
              passTimes.length > 5
                ? `${passTimes[0]} ~ ${passTimes[passTimes.length - 1]} (${passTimes.length}회)`
                : passTimes.join(", ");
            const kindTag =
              matchedDeps.length === 0 && schType === "regular"
                ? "정규 없음(교대조)"
                : schType === "shift"
                ? "교대조"
                : en.shiftOnly
                ? "교대조"
                : "정규";
            return `
              <div style="padding:6px 0;border-top:1px solid var(--border-default);">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <strong style="color:${escHtml(en.color)}">${escHtml(en.routeId)} ${escHtml(en.routeName.replace(/^\([^)]+\)\s*/, ""))}</strong>
                  <span style="font-size:11px;color:var(--text-secondary);">H3 ${en.busMinToH3}분 · ${escHtml(kindTag)}</span>
                </div>
                <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px;">정류장 통과: ${escHtml(preview || en.scheduleNote)}</div>
                <div style="margin-top:6px;display:flex;gap:6px;">
                  <button type="button" data-map-route-focus="${escHtml(en.routeId)}" class="mini-action-btn">노선 강조</button>
                  <button type="button" data-map-route-tt="${escHtml(en.routeId)}" class="mini-action-btn" style="border-color:var(--accent-border);background:var(--accent-soft);color:var(--accent-hover);">시간표</button>
                </div>
              </div>
            `;
          })
          .join("");

        marker
          .bindPopup(
            `<div style="min-width:240px;">
              <div style="font-weight:600;font-size:13.5px;margin-bottom:4px;">${escHtml(uStop.primaryName)}</div>
              <div style="font-size:11.5px;color:var(--text-muted);margin-bottom:4px;">통합 정류장 · 경유 노선 ${activeEntries.length}개</div>
              ${rowsHtml}
            </div>`
          )
          .openPopup();
      });
    });
  }

  function isAptOnFocusedRoute(apt, commute, focusedRouteId) {
    if (!focusedRouteId) return false;
    if (commute && Array.isArray(commute.matchedRouteIds)) {
      return commute.matchedRouteIds.includes(focusedRouteId);
    }
    return (apt._routeStopCache || []).some((s) => s.routeId === focusedRouteId && s.dist <= 650);
  }

  function buildAptPinHtml(apt, commute, state, zoomTier) {
    const metric = state.map.metric || "REAL_AVG";
    const isSelected =
      state.selection.apartmentId === apt.id || state.selection.previewApartmentId === apt.id;
    const isHovered = state.selection.hoveredApartmentId === apt.id;

    // In Route Explore mode, keep map crisp so real road lines, arrows & stop labels stay completely readable!
    if (metric === "ROUTES" && !isSelected && !isHovered) {
      const focusedRouteId = state.selection.focusedRouteId;
      if (!focusedRouteId || !isAptOnFocusedRoute(apt, commute, focusedRouteId)) {
        return `<div class="apt-dot-muted" title="${escHtml(apt.name)}"></div>`;
      }
      if (zoomTier <= 2) {
        return `<div class="apt-dot-route" title="${escHtml(apt.name)}"></div>`;
      }
      const pTxt = apt.realPriceAvgEok !== null ? formatEok(apt.realPriceAvgEok, 1) : "미확인";
      if (zoomTier >= 4) {
        return `<div class="apt-pin tone-mid"><span class="apt-pin-name">${escHtml(apt.name)}</span><span>${escHtml(pTxt)}</span></div>`;
      }
      return `<div class="apt-pin tone-mid"><span>${escHtml(pTxt)}</span></div>`;
    }

    const displayMetric = metric === "ROUTES" ? "REAL_AVG" : metric;
    const tone = getMarkerTone(apt, commute, displayMetric);
    const mainText = getMarkerDisplayText(apt, commute, displayMetric);
    const isFav = state.favorites.has(apt.id);
    const compIdx = state.compareIds.indexOf(apt.id);

    const classes = ["apt-pin", `tone-${tone}`];
    if (isSelected) classes.push("is-selected");
    else if (isHovered) classes.push("is-hovered");

    const compBadge = compIdx >= 0 ? `<span class="apt-pin-tag">${compIdx + 1}</span>` : "";
    const favMark = isFav
      ? `<span class="apt-pin-fav" aria-label="찜"><svg width="11" height="11" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M10 16.8s-6.5-4.1-6.5-8.7A3.9 3.9 0 0 1 10 5.3a3.9 3.9 0 0 1 6.5 2.8c0 4.6-6.5 8.7-6.5 8.7Z"/></svg></span>`
      : "";

    let extra = "";
    if (zoomTier >= 4 || isSelected) {
      const subCommute =
        displayMetric !== "COMMUTE" && commute && commute.totalCommuteMin !== null
          ? `<span class="apt-pin-sub">${commute.totalCommuteMin}분</span>`
          : "";
      extra = `<span class="apt-pin-name">${escHtml(apt.name)}</span><span>${escHtml(mainText)}</span>${subCommute}`;
    } else if (zoomTier === 3) {
      const subCommute =
        displayMetric !== "COMMUTE" && commute && commute.totalCommuteMin !== null
          ? `<span class="apt-pin-sub">· ${commute.totalCommuteMin}분</span>`
          : "";
      extra = `<span>${escHtml(mainText)}</span>${subCommute}`;
    } else {
      extra = `<span>${escHtml(mainText)}</span>`;
    }

    return `<div class="${classes.join(" ")}">${compBadge}${favMark}${extra}</div>`;
  }

  function getMarkerPriority(apt, state) {
    if (state.selection.apartmentId === apt.id || state.selection.previewApartmentId === apt.id) return 1000;
    if (state.selection.hoveredApartmentId === apt.id) return 900;
    if (state.compareIds.includes(apt.id)) return 750;
    if (state.favorites.has(apt.id)) return 650;
    return 300;
  }

  function formatClusterMetricSub(group, evaluated, metric) {
    if (metric === "COMMUTE") {
      const mins = group
        .map((a) => evaluated.commuteById.get(a.id)?.totalCommuteMin)
        .filter((v) => v !== null && v !== undefined);
      if (mins.length === 0) return "";
      return `평균 ${Math.round(mins.reduce((s, v) => s + v, 0) / mins.length)}분`;
    }
    if (metric === "SPREAD") {
      const sp = group.map((a) => a.spreadEok).filter((v) => v !== null && v !== undefined);
      if (sp.length === 0) return "";
      const avg = sp.reduce((s, v) => s + v, 0) / sp.length;
      return `${avg > 0 ? "+" : ""}${avg.toFixed(1)}억`;
    }
    const basis = metric === "ASKING_MIN" ? "ASKING_MIN" : "REAL_AVG";
    const vals = group.map((a) => getActivePriceEok(a, basis)).filter((v) => v !== null);
    if (vals.length === 0) return "";
    return `${(vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1)}억`;
  }

  function syncMarkers(payload, forceClusterRecalc = false) {
    if (!map) return;
    const { state, evaluated, apartmentsById } = payload;
    const zoom = map.getZoom();
    const zoomTier = getZoomTier(zoom);
    const tierChanged = zoomTier !== lastZoomTier;
    lastZoomTier = zoomTier;
    const isRouteExplore = state.map.metric === "ROUTES";

    // Build visible list (include selected bypassed complex if any)
    const list = evaluated.filtered.slice();
    if (
      state.selection.apartmentId &&
      !evaluated.visibleIdSet.has(state.selection.apartmentId) &&
      apartmentsById.has(state.selection.apartmentId)
    ) {
      list.push(apartmentsById.get(state.selection.apartmentId));
    }

    // Screen-space clustering (disabled in ROUTES mode so cluster bubbles never cover shuttle routes!)
    clusterGroup.clearLayers();
    const useClustering = !isRouteExplore && (zoomTier === 1 || (zoomTier === 2 && list.length > 28));
    const individualApts = [];

    if (useClustering) {
      const cellPx = zoomTier === 1 ? 66 : 44;
      const buckets = new Map();

      for (const apt of list) {
        const prio = getMarkerPriority(apt, state);
        if (prio >= 900 || (zoomTier >= 2 && prio >= 650)) {
          individualApts.push(apt);
          continue;
        }
        const pt = map.latLngToContainerPoint([apt.lat, apt.lng]);
        const key = `${Math.floor(pt.x / cellPx)}:${Math.floor(pt.y / cellPx)}`;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(apt);
      }

      for (const group of buckets.values()) {
        if (group.length === 1) {
          individualApts.push(group[0]);
        } else {
          const avgLat = group.reduce((s, a) => s + a.lat, 0) / group.length;
          const avgLng = group.reduce((s, a) => s + a.lng, 0) / group.length;
          const subStr = formatClusterMetricSub(group, evaluated, state.map.metric);

          const icon = L.divIcon({
            className: "",
            html: `<div class="cluster-pin"><span class="cluster-pin-cnt">${group.length}</span>${subStr ? `<span class="cluster-pin-sub">${escHtml(subStr)}</span>` : ""}</div>`,
            iconAnchor: [25, 25],
          });

          const cMarker = L.marker([avgLat, avgLng], { icon, zIndexOffset: 450 }).addTo(clusterGroup);
          cMarker.on("click", (e) => {
            L.DomEvent.stopPropagation(e);
            fitPoints(group.map((a) => [a.lat, a.lng]), [50, 50], Math.min(16, zoom + 2));
          });
        }
      }
    } else {
      individualApts.push(...list);
    }

    // Diff update on markerCache (reuses Leaflet L.Marker instances!)
    const nextVisibleIds = new Set(individualApts.map((a) => a.id));

    for (const [id, entry] of markerCache.entries()) {
      if (!nextVisibleIds.has(id) && entry.visible) {
        markerGroup.removeLayer(entry.marker);
        entry.visible = false;
      }
    }

    for (const apt of individualApts) {
      const commute = evaluated.commuteById.get(apt.id);
      const prio = getMarkerPriority(apt, state);
      const isSelected =
        state.selection.apartmentId === apt.id || state.selection.previewApartmentId === apt.id;
      const isHovered = state.selection.hoveredApartmentId === apt.id;
      const isFav = state.favorites.has(apt.id);
      const compIdx = state.compareIds.indexOf(apt.id);
      const onFocusedRoute = isRouteExplore ? isAptOnFocusedRoute(apt, commute, state.selection.focusedRouteId) : false;
      const isMutedDot =
        isRouteExplore && !isSelected && !isHovered && (!onFocusedRoute || zoomTier <= 2);
      const displayMetric = isRouteExplore ? "REAL_AVG" : state.map.metric;
      const dispText = getMarkerDisplayText(apt, commute, displayMetric);
      const tone = getMarkerTone(apt, commute, displayMetric);

      const sig = `${zoomTier}|${state.map.metric}|${state.selection.focusedRouteId || ""}|${onFocusedRoute}|${isMutedDot}|${tone}|${dispText}|${commute?.totalCommuteMin ?? ""}|${isSelected}|${isHovered}|${isFav}|${compIdx}`;
      let entry = markerCache.get(apt.id);
      const anchor = isMutedDot ? (onFocusedRoute ? [7, 7] : [5, 5]) : [34, 14];
      const effPrio = isMutedDot ? (onFocusedRoute ? 360 : 150) : prio;

      if (!entry) {
        const icon = L.divIcon({
          className: "",
          html: buildAptPinHtml(apt, commute, state, zoomTier),
          iconAnchor: anchor,
        });
        const marker = L.marker([apt.lat, apt.lng], { icon, zIndexOffset: effPrio });
        marker.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          if (callbacks.onAptClick) callbacks.onAptClick(apt.id);
        });
        marker.on("mouseover", () => {
          if (callbacks.onAptHover) callbacks.onAptHover(apt.id);
        });
        marker.on("mouseout", () => {
          if (callbacks.onAptHover) callbacks.onAptHover(null);
        });
        entry = { marker, signature: sig, visible: false };
        markerCache.set(apt.id, entry);
      } else if (entry.signature !== sig || tierChanged || forceClusterRecalc) {
        entry.marker.setIcon(
          L.divIcon({
            className: "",
            html: buildAptPinHtml(apt, commute, state, zoomTier),
            iconAnchor: anchor,
          })
        );
        entry.marker.setZIndexOffset(effPrio);
        entry.signature = sig;
      }

      if (!entry.visible) {
        entry.marker.addTo(markerGroup);
        entry.visible = true;
      }
    }
  }

  // Surgical hover update: ONLY touches the 1-2 changed markers (never tears down clusters/routes/stops!)
  function updateHoverMarker(prevId, nextId) {
    if (!map || !lastRenderPayload) return;
    const { state, evaluated, apartmentsById } = lastRenderPayload;
    const zoomTier = getZoomTier(map.getZoom());
    const isRouteExplore = state.map.metric === "ROUTES";
    [prevId, nextId].forEach((id) => {
      if (!id) return;
      const entry = markerCache.get(id);
      const apt = apartmentsById.get(id);
      if (!entry || !entry.visible || !apt) return;
      const commute = evaluated.commuteById.get(id);
      const isSelected =
        state.selection.apartmentId === apt.id || state.selection.previewApartmentId === apt.id;
      const isHovered = state.selection.hoveredApartmentId === apt.id;
      const onFocusedRoute = isRouteExplore ? isAptOnFocusedRoute(apt, commute, state.selection.focusedRouteId) : false;
      const isMutedDot =
        isRouteExplore && !isSelected && !isHovered && (!onFocusedRoute || zoomTier <= 2);
      entry.marker.setIcon(
        L.divIcon({
          className: "",
          html: buildAptPinHtml(apt, commute, state, zoomTier),
          iconAnchor: isMutedDot ? (onFocusedRoute ? [7, 7] : [5, 5]) : [34, 14],
        })
      );
      entry.marker.setZIndexOffset(isMutedDot ? (onFocusedRoute ? 360 : 150) : getMarkerPriority(apt, state));
      entry.signature = "";
    });
  }

  function updateRouteHoverOnly(payload) {
    lastRenderPayload = payload;
    if (!map) return;
    syncRoutes(payload);
    syncStopsAndRadius(payload);
  }

  function render(payload) {
    lastRenderPayload = payload;
    if (!map) return;
    if (payload.state.map.tile !== currentTile) {
      setTile(payload.state.map.tile);
    }
    syncRoutes(payload);
    syncStopsAndRadius(payload);
    syncMarkers(payload, false);
  }

  function updateLegend(metric) {
    const el = document.getElementById("mapLegend");
    if (!el) return;
    if (metric === "ROUTES") {
      el.innerHTML = `
        <div class="legend-row">
          <span class="legend-chip"><span class="legend-swatch" style="background:#1D4ED8;border-color:#fff"></span>노선별 도로 경로</span>
          <span class="legend-chip"><span class="legend-swatch" style="background:#111827;border-color:#fff;border-radius:99px"></span>시점·종점 정류장</span>
        </div>
        <div style="font-size:11px;color:var(--text-muted);">방향 화살표: H3 출근 방향 · 노선 선·배지 클릭 시 정류장 타임라인 표시</div>
      `;
      return;
    }
    let items = [];
    if (metric === "COMMUTE") {
      items = [
        { bg: "#E7F3F1", bd: "#6C9D97", label: "15분 이내" },
        { bg: "#FFFFFF", bd: "#94A3B8", label: "16~25분" },
        { bg: "#E7EBF2", bd: "#79869B", label: "26분 이상" },
      ];
    } else if (metric === "SPREAD") {
      items = [
        { bg: "#E7F3F1", bd: "#6C9D97", label: "실거래 대비 -5% 이하" },
        { bg: "#FFFFFF", bd: "#94A3B8", label: "±5% 이내" },
        { bg: "#E7EBF2", bd: "#79869B", label: "+5% 이상" },
      ];
    } else {
      const title = metric === "ASKING_MIN" ? "매매 최저호가" : "최근 실거래 평균";
      items = [
        { bg: "#E7F3F1", bd: "#6C9D97", label: `${title} 6억 미만` },
        { bg: "#FFFFFF", bd: "#94A3B8", label: "6~9억" },
        { bg: "#E7EBF2", bd: "#79869B", label: "9억 이상" },
      ];
    }
    el.innerHTML = `
      <div class="legend-row">
        ${items
          .map(
            (i) =>
              `<span class="legend-chip"><span class="legend-swatch" style="background:${i.bg};border-color:${i.bd}"></span>${escHtml(i.label)}</span>`
          )
          .join("")}
      </div>
      <div style="font-size:11px;color:var(--text-muted);">실선: 실제 도로 기반 예상 셔틀 노선 (클릭 시 강조) · 점선: 직선거리 예상 도보</div>
    `;
  }

  return {
    init,
    render,
    updateHoverMarker,
    updateRouteHoverOnly,
    updateLegend,
    setTile,
    invalidate,
    getBoundsObj,
    setViewProgrammatic,
    panToIfNeeded,
    fitPoints,
    getZoom: () => (map ? map.getZoom() : 12),
  };
}
