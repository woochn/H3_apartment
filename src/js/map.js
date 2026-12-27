// Leaflet Map Engine: Low-Opacity Network Pane, Marker Diff Cache, 4-Tier Zoom Clustering & Bidirectional Highlight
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

function createMapController(containerId, callbacks) {
  let map = null;
  let tileLayer = null;
  let currentTile = "google_m";
  let isProgrammaticMove = false;
  let routeHoverTimer = null;

  // Dedicated layers
  let bgNetworkGroup = null;
  let spotlightRouteGroup = null;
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

    // Custom panes: dedicated low-opacity pane prevents stacked route muddiness!
    const bgPane = map.createPane("shuttleBgPane");
    bgPane.style.zIndex = 360;
    bgPane.style.opacity = "0.42";

    const spotPane = map.createPane("shuttleSpotPane");
    spotPane.style.zIndex = 390;

    bgNetworkGroup = L.layerGroup().addTo(map);
    radiusGroup = L.layerGroup().addTo(map);
    spotlightRouteGroup = L.layerGroup().addTo(map);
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
    map.setView([lat, lng], zoom, { animate: true });
    setTimeout(() => { isProgrammaticMove = false; }, 400);
  }

  function panToIfNeeded(lat, lng, minZoom = 15) {
    if (!map) return;
    const curZoom = map.getZoom();
    const targetLatLng = L.latLng(lat, lng);
    const inBounds = map.getBounds().pad(-0.12).contains(targetLatLng);
    isProgrammaticMove = true;
    if (!inBounds || curZoom < minZoom) {
      map.setView(targetLatLng, Math.max(curZoom, minZoom), { animate: true });
    }
    setTimeout(() => { isProgrammaticMove = false; }, 400);
  }

  function fitPoints(points, padding = [44, 44], maxZoom = 16) {
    if (!map || !points || points.length === 0) return;
    isProgrammaticMove = true;
    if (points.length === 1) {
      map.setView(points[0], Math.min(maxZoom, 15), { animate: true });
    } else {
      map.fitBounds(L.latLngBounds(points), { padding, maxZoom, animate: true });
    }
    setTimeout(() => { isProgrammaticMove = false; }, 450);
  }

  function syncRoutes(payload) {
    if (!map) return;
    const { state, routes, evaluated } = payload;
    bgNetworkGroup.clearLayers();
    spotlightRouteGroup.clearLayers();

    const activeRouteIds = state.filters.includedRouteIds;
    const selectedApt = state.selection.apartmentId
      ? evaluated.commuteById.get(state.selection.apartmentId)
      : null;

    // Determine spotlighted route IDs
    const spotlightIds = new Set();
    if (state.selection.focusedRouteId) spotlightIds.add(state.selection.focusedRouteId);
    if (state.selection.hoveredRouteId) spotlightIds.add(state.selection.hoveredRouteId);
    if (selectedApt && selectedApt.displayStop) {
      spotlightIds.add(selectedApt.displayStop.routeId);
    }

    const hasSpotlight = spotlightIds.size > 0;
    const bgPane = map.getPane("shuttleBgPane");
    if (bgPane) {
      bgPane.style.opacity = hasSpotlight ? "0.18" : "0.42";
    }

    // 1. Muted background shuttle network (no black outline clutter!)
    if (state.map.showNetwork) {
      routes.forEach((route) => {
        if (!activeRouteIds.has(route.id)) return;
        if (spotlightIds.has(route.id)) return;
        const latlngs = (route.stops || []).map((s) => [s.lat, s.lng]);
        if (latlngs.length < 2) return;

        const isLocal = route.type === "LOCAL";
        const line = L.polyline(latlngs, {
          pane: "shuttleBgPane",
          color: isLocal ? "#547FA3" : "#777D99",
          weight: isLocal ? 2.2 : 1.8,
          opacity: isLocal ? 0.72 : 0.56,
          lineCap: "round",
          lineJoin: "round",
        }).addTo(bgNetworkGroup);

        line.on("mouseover", () => {
          clearTimeout(routeHoverTimer);
          routeHoverTimer = setTimeout(() => {
            if (callbacks.onRouteHover) callbacks.onRouteHover(route.id);
          }, 120);
        });
        line.on("mouseout", () => {
          clearTimeout(routeHoverTimer);
          if (callbacks.onRouteHover) callbacks.onRouteHover(null);
        });
        line.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          if (callbacks.onRouteClick) callbacks.onRouteClick(route.id);
        });
      });
    }

    // 2. Spotlighted route(s): crisp white halo + vivid route color
    routes.forEach((route) => {
      if (!spotlightIds.has(route.id)) return;
      const latlngs = (route.stops || []).map((s) => [s.lat, s.lng]);
      if (latlngs.length < 2) return;

      L.polyline(latlngs, {
        pane: "shuttleSpotPane",
        color: "#FFFFFF",
        weight: 7,
        opacity: 0.9,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(spotlightRouteGroup);

      const vivid = L.polyline(latlngs, {
        pane: "shuttleSpotPane",
        color: route.color || "#2563EB",
        weight: 4.5,
        opacity: 0.96,
        lineCap: "round",
        lineJoin: "round",
      }).addTo(spotlightRouteGroup);

      vivid.bindTooltip(
        `<strong>${escHtml(route.id)} ${escHtml(route.name.replace(/^\([^)]+\)\s*/, ""))}</strong><br/>${escHtml(route.scheduleNote || "")}`,
        { sticky: true }
      );
      vivid.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        if (callbacks.onRouteClick) callbacks.onRouteClick(route.id);
      });
    });
  }

  function syncStopsAndRadius(payload) {
    if (!map) return;
    const { state, uniqueStops, apartmentsById, evaluated } = payload;
    stopsGroup.clearLayers();
    radiusGroup.clearLayers();

    const zoom = map.getZoom();
    const activeRouteIds = state.filters.includedRouteIds;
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
    }

    const showDetailedStops = Boolean(focusedRouteId) || state.map.showAllStops || zoom >= 15;
    if (!showDetailedStops && !selectedStopKey) return;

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

      const icon = showProminent
        ? L.divIcon({
            className: "",
            html: `<div class="stop-marker-pin" style="background:${badgeColor}">${escHtml(labelNum)}</div>`,
            iconAnchor: [11, 11],
          })
        : L.divIcon({
            className: "",
            html: `<div class="stop-marker-dot"></div>`,
            iconAnchor: [5, 5],
          });

      const marker = L.marker([uStop.lat, uStop.lng], {
        icon,
        zIndexOffset: isSelectedStop ? 700 : focusedEntry ? 600 : 300,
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
              <div style="padding:6px 0;border-top:1px solid #E2E7EF;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <strong style="color:${escHtml(en.color)}">${escHtml(en.routeId)} ${escHtml(en.routeName.replace(/^\([^)]+\)\s*/, ""))}</strong>
                  <span style="font-size:11px;color:#526175;">H3 ${en.busMinToH3}분 · ${escHtml(kindTag)}</span>
                </div>
                <div style="font-size:11.5px;color:#334155;margin-top:2px;">정류장 통과: ${escHtml(preview || en.scheduleNote)}</div>
                <div style="margin-top:4px;display:flex;gap:6px;">
                  <button type="button" data-map-route-focus="${escHtml(en.routeId)}" style="padding:2px 8px;border-radius:5px;border:1px solid #CBD5E1;background:#fff;font-size:11px;font-weight:700;cursor:pointer;">노선 강조</button>
                  <button type="button" data-map-route-tt="${escHtml(en.routeId)}" style="padding:2px 8px;border-radius:5px;border:1px solid #BFDBFE;background:#EFF6FF;color:#1D4ED8;font-size:11px;font-weight:700;cursor:pointer;">시간표</button>
                </div>
              </div>
            `;
          })
          .join("");

        marker
          .bindPopup(
            `<div style="min-width:240px;">
              <div style="font-weight:800;font-size:13.5px;margin-bottom:4px;">${escHtml(uStop.primaryName)}</div>
              <div style="font-size:11.5px;color:#66768C;margin-bottom:4px;">통합 정류장 · 경유 노선 ${activeEntries.length}개</div>
              ${rowsHtml}
            </div>`
          )
          .openPopup();
      });
    });
  }

  function buildAptPinHtml(apt, commute, state, zoomTier) {
    const metric = state.map.metric || "REAL_AVG";
    const tone = getMarkerTone(apt, commute, metric);
    const mainText = getMarkerDisplayText(apt, commute, metric);
    const isSelected =
      state.selection.apartmentId === apt.id || state.selection.previewApartmentId === apt.id;
    const isHovered = state.selection.hoveredApartmentId === apt.id;
    const isFav = state.favorites.has(apt.id);
    const compIdx = state.compareIds.indexOf(apt.id);

    const classes = ["apt-pin", `tone-${tone}`];
    if (isSelected) classes.push("is-selected");
    else if (isHovered) classes.push("is-hovered");

    const compBadge = compIdx >= 0 ? `<span class="apt-pin-tag">${compIdx + 1}</span>` : "";
    const favMark = isFav ? `<span class="apt-pin-fav" aria-label="찜">★</span>` : "";

    let extra = "";
    if (zoomTier >= 4 || isSelected) {
      const subCommute =
        metric !== "COMMUTE" && commute && commute.totalCommuteMin !== null
          ? `<span class="apt-pin-sub">${commute.totalCommuteMin}분</span>`
          : "";
      extra = `<span class="apt-pin-name">${escHtml(apt.name)}</span><span>${escHtml(mainText)}</span>${subCommute}`;
    } else if (zoomTier === 3) {
      const subCommute =
        metric !== "COMMUTE" && commute && commute.totalCommuteMin !== null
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

    // Build visible list (include selected bypassed complex if any)
    const list = evaluated.filtered.slice();
    if (
      state.selection.apartmentId &&
      !evaluated.visibleIdSet.has(state.selection.apartmentId) &&
      apartmentsById.has(state.selection.apartmentId)
    ) {
      list.push(apartmentsById.get(state.selection.apartmentId));
    }

    // Screen-space clustering for Tier 1 (Z11~12) and tight collisions in Tier 2 (Z13~14)
    clusterGroup.clearLayers();
    const useClustering = zoomTier === 1 || (zoomTier === 2 && list.length > 28);
    const individualApts = [];

    if (useClustering) {
      const cellPx = zoomTier === 1 ? 66 : 44;
      const buckets = new Map();

      // Priority complexes (selected / hovered / compare / fav) always stay unclustered when Tier >= 2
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
      const dispText = getMarkerDisplayText(apt, commute, state.map.metric);
      const tone = getMarkerTone(apt, commute, state.map.metric);

      const sig = `${zoomTier}|${state.map.metric}|${tone}|${dispText}|${commute?.totalCommuteMin ?? ""}|${isSelected}|${isHovered}|${isFav}|${compIdx}`;
      let entry = markerCache.get(apt.id);

      if (!entry) {
        const icon = L.divIcon({
          className: "",
          html: buildAptPinHtml(apt, commute, state, zoomTier),
          iconAnchor: [34, 14],
        });
        const marker = L.marker([apt.lat, apt.lng], { icon, zIndexOffset: prio });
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
            iconAnchor: [34, 14],
          })
        );
        entry.marker.setZIndexOffset(prio);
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
    [prevId, nextId].forEach((id) => {
      if (!id) return;
      const entry = markerCache.get(id);
      const apt = apartmentsById.get(id);
      if (!entry || !entry.visible || !apt) return;
      const commute = evaluated.commuteById.get(id);
      entry.marker.setIcon(
        L.divIcon({
          className: "",
          html: buildAptPinHtml(apt, commute, state, zoomTier),
          iconAnchor: [34, 14],
        })
      );
      entry.marker.setZIndexOffset(getMarkerPriority(apt, state));
      entry.signature = ""; // force refresh on next sync if needed
    });
  }

  function updateRouteHoverOnly(payload) {
    lastRenderPayload = payload;
    if (!map) return;
    syncRoutes(payload);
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
    let items = [];
    if (metric === "COMMUTE") {
      items = [
        { bg: "#E7F3F1", bd: "#6C9D97", label: "15분 이내" },
        { bg: "#FFFFFF", bd: "#94A3B8", label: "16~25분" },
        { bg: "#E7EBF2", bd: "#79869B", label: "26분 이상" },
      ];
    } else if (metric === "SPREAD") {
      items = [
        { bg: "#E7F3F1", bd: "#6C9D97", label: "실거래 대비 -5%↓" },
        { bg: "#FFFFFF", bd: "#94A3B8", label: "±5% 이내" },
        { bg: "#E7EBF2", bd: "#79869B", label: "+5%↑" },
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
      <div style="font-size:11px;color:#66768C;">배경 실선: 정류장 직선 연결망 · 점선: 직선거리 기준 예상 도보</div>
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
