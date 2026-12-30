// Shuttle Distance Matrix, Deduplicated Stops & Schedule-Aware Commute Engine
function makeStopKey(lat, lng) {
  return `${Number(lat).toFixed(5)},${Number(lng).toFixed(5)}`;
}

function getDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function isCampusStopName(name) {
  if (!name) return false;
  return (
    name.includes("H1") ||
    name.includes("H2") ||
    name.includes("H3") ||
    name.includes("캠퍼스")
  );
}

function getRouteH3ElapsedMin(route) {
  if (!route || !Array.isArray(route.stops) || route.stops.length === 0) return 15;
  const h3Stop =
    route.stops.find((s) => s.name && s.name.includes("H3")) ||
    route.stops[route.stops.length - 1];
  return Number(h3Stop.elapsedMin || 0);
}

function getRouteDeparturesBySchedule(route, scheduleType, stopNo = null) {
  const regular = Array.isArray(route.regularDepartures) ? route.regularDepartures : [];
  const shift = Array.isArray(route.shiftDepartures) ? route.shiftDepartures : [];
  const scopes = route.departureStopScopes || null;

  const isAllowedAtStop = (dep) => {
    if (stopNo === null || stopNo === undefined || !scopes || !scopes[dep]) return true;
    return scopes[dep].includes(stopNo);
  };

  if (scheduleType === "regular") {
    return regular.filter(isAllowedAtStop).map((t) => ({ dep: t, kind: "regular" }));
  }
  if (scheduleType === "shift") {
    return shift.filter(isAllowedAtStop).map((t) => ({ dep: t, kind: "shift" }));
  }
  return [
    ...regular.filter(isAllowedAtStop).map((t) => ({ dep: t, kind: "regular" })),
    ...shift.filter(isAllowedAtStop).map((t) => ({ dep: t, kind: "shift" })),
  ];
}

function buildUniqueStops(routes) {
  const map = new Map();
  routes.forEach((route) => {
    const h3Min = getRouteH3ElapsedMin(route);
    (route.stops || []).forEach((stop) => {
      if (isCampusStopName(stop.name)) return;
      const key = makeStopKey(stop.lat, stop.lng);
      if (!map.has(key)) {
        map.set(key, {
          key,
          lat: Number(stop.lat),
          lng: Number(stop.lng),
          primaryName: stop.name,
          entries: [],
        });
      }
      map.get(key).entries.push({
        routeId: route.id,
        routeName: route.name,
        routeType: route.type,
        color: route.color,
        stopNo: stop.no,
        stopName: stop.name,
        elapsedMin: Number(stop.elapsedMin || 0),
        busMinToH3: Math.max(1, h3Min - Number(stop.elapsedMin || 0)),
        route,
        shiftOnly: Boolean(route.shiftOnly),
        scheduleNote: route.scheduleNote || "",
      });
    });
  });
  return Array.from(map.values());
}

function precomputeApartmentRouteCache(apartments, routes) {
  const routesById = new Map(routes.map((r) => [r.id, r]));
  apartments.forEach((apt) => {
    const cache = [];
    routes.forEach((route) => {
      const h3Min = getRouteH3ElapsedMin(route);
      (route.stops || []).forEach((stop) => {
        if (isCampusStopName(stop.name)) return;
        const dist = getDistanceMeters(apt.lat, apt.lng, stop.lat, stop.lng);
        const walkMin = Math.max(1, Math.round(dist / 67));
        const elapsed = Number(stop.elapsedMin || 0);
        const busMinToH3 = Math.max(1, h3Min - elapsed);
        cache.push({
          routeId: route.id,
          routeName: route.name,
          routeType: route.type,
          routeColor: route.color,
          stopKey: makeStopKey(stop.lat, stop.lng),
          stopNo: stop.no,
          stopName: stop.name,
          stopLat: Number(stop.lat),
          stopLng: Number(stop.lng),
          elapsedMin: elapsed,
          dist,
          walkMin,
          busMinToH3,
          totalMin: walkMin + busMinToH3,
          hasRegular: (route.regularDepartures || []).length > 0,
          hasShift: (route.shiftDepartures || []).length > 0,
          shiftOnly: Boolean(route.shiftOnly),
          multiOriginNote: route.multiOriginNote || "",
        });
      });
    });
    cache.sort((a, b) => a.dist - b.dist || a.totalMin - b.totalMin);
    apt._routeStopCache = cache;
    apt._routesById = routesById;
  });
}

function findBestDepartureForCandidate(candidate, route, scheduleType, arrivalTarget, arrivalWindowMin, walkBufferMin) {
  const deps = getRouteDeparturesBySchedule(route, scheduleType, candidate.stopNo);
  if (deps.length === 0) return null;

  const h3Total = getRouteH3ElapsedMin(route);
  const stopElapsed = candidate.elapsedMin;
  const targetMin = arrivalTarget ? parseTimeToMinutes(arrivalTarget) : null;
  const windowMin = Number(arrivalWindowMin || 30);

  const enriched = deps
    .map(({ dep, kind }) => {
      const depMin = parseTimeToMinutes(dep);
      if (depMin === null) return null;
      const boardMin = depMin + stopElapsed;
      const arriveMin = depMin + h3Total;
      const leaveMin = boardMin - candidate.walkMin - Number(walkBufferMin || 0);
      return {
        kind,
        originDep: dep,
        boardMin,
        boardTime: formatMinutesToTime(boardMin),
        arriveMin,
        arriveTime: formatMinutesToTime(arriveMin),
        leaveTime: formatMinutesToTime(leaveMin),
      };
    })
    .filter(Boolean);

  if (targetMin !== null) {
    const windowStart = targetMin - windowMin;
    const inWindow = enriched.filter((e) => e.arriveMin >= windowStart && e.arriveMin <= targetMin);
    if (inWindow.length > 0) {
      inWindow.sort((a, b) => b.arriveMin - a.arriveMin);
      return { best: inWindow[0], matchedWindow: true, validCount: inWindow.length, earlyAlternative: null };
    }
    // Strictly do NOT treat out-of-window departures as matching target window; keep as informational earlyAlternative
    const beforeTarget = enriched.filter((e) => e.arriveMin < windowStart);
    beforeTarget.sort((a, b) => b.arriveMin - a.arriveMin);
    return {
      best: null,
      matchedWindow: false,
      validCount: 0,
      earlyAlternative: beforeTarget[0] || null,
    };
  }

  enriched.sort((a, b) => Math.abs(a.arriveMin - 500) - Math.abs(b.arriveMin - 500));
  return { best: enriched[0] || null, matchedWindow: true, validCount: enriched.length, earlyAlternative: null };
}

/**
 * Evaluates stop reachability & schedule-aware optimal commute on the SAME stop candidate pool.
 * Fixes Audit #1 & #2:
 * - No arbitrary 9km fallback when filtering by a subset/solo route!
 * - Applies requiredRouteId (from exact "R1" search) + includedRouteIds + distance + walkMin together!
 * - Strictly enforces target arrival window [target - window, target]!
 */
function evaluateApartmentCommute(apt, routesById, filters, walkBufferMin = 3, requiredRouteId = null) {
  const cache = apt._routeStopCache || [];
  const included = filters.includedRouteIds;
  const maxDist = filters.maxWalkDistance; // null | 300 | 500 | 650
  const maxWalkMin = filters.maxWalkMinutes;
  const scheduleType = filters.scheduleType || "regular";
  const arrivalTarget = filters.arrivalTarget || null;
  const arrivalWindowMin = filters.arrivalWindowMin || 30;
  const defaultReachRadius = 650;

  // Step 1: Determine truly reachable stops under active routes + distance + walkMin + requiredRouteId
  const reachableStops = [];
  for (const c of cache) {
    if (included && !included.has(c.routeId)) continue;
    if (requiredRouteId && c.routeId !== requiredRouteId) continue;

    if (maxDist !== null && maxDist !== undefined) {
      if (c.dist > maxDist) continue;
    } else {
      // Default reachability: <=650m OR this complex's own designated routeId (handles e.g. apt17 at 793m)
      if (c.dist > defaultReachRadius && c.routeId !== apt.routeId) continue;
    }

    if (maxWalkMin !== null && maxWalkMin !== undefined && c.walkMin > maxWalkMin) continue;
    reachableStops.push(c);
  }

  // Deduplicate by routeId: keep fastest stop per route
  const perRouteBest = new Map();
  for (const c of reachableStops) {
    const prev = perRouteBest.get(c.routeId);
    if (!prev || c.totalMin < prev.totalMin || (c.totalMin === prev.totalMin && c.dist < prev.dist)) {
      perRouteBest.set(c.routeId, c);
    }
  }

  const allReachableOptions = [];
  const eligibleOptions = [];

  for (const cand of perRouteBest.values()) {
    const route = routesById.get(cand.routeId);
    if (!route) continue;
    const depInfo = findBestDepartureForCandidate(
      cand,
      route,
      scheduleType,
      arrivalTarget,
      arrivalWindowMin,
      walkBufferMin
    );
    const anyDepInfo =
      (depInfo && depInfo.best)
        ? depInfo
        : findBestDepartureForCandidate(cand, route, "all", null, arrivalWindowMin, walkBufferMin);

    const matchedStrict = Boolean(depInfo && depInfo.best && (!arrivalTarget || depInfo.matchedWindow));
    const opt = {
      ...cand,
      scheduleNote: route.scheduleNote || "",
      operator: route.operator || "",
      matchedSchedule: matchedStrict,
      matchedWindow: Boolean(depInfo && depInfo.matchedWindow),
      validDepartureCount: depInfo ? depInfo.validCount : 0,
      recommendedDeparture: depInfo ? depInfo.best : null,
      earlyAlternative: depInfo ? depInfo.earlyAlternative : null,
      fallbackDeparture: anyDepInfo ? anyDepInfo.best : null,
    };
    allReachableOptions.push(opt);
    if (matchedStrict) {
      eligibleOptions.push(opt);
    }
  }

  eligibleOptions.sort((a, b) => a.totalMin - b.totalMin || a.walkMin - b.walkMin || a.dist - b.dist);
  allReachableOptions.sort(
    (a, b) => Number(b.matchedSchedule) - Number(a.matchedSchedule) || a.totalMin - b.totalMin || a.dist - b.dist
  );

  const best = eligibleOptions[0] || null;
  const fallbackStop = best || allReachableOptions[0] || null;
  const shiftOnlyAvailable = !best && allReachableOptions.length > 0 && allReachableOptions.every((o) => o.shiftOnly);

  return {
    hasReachableStop: allReachableOptions.length > 0,
    hasEligibleRoute: Boolean(best),
    shiftOnlyAvailable,
    best,
    displayStop: fallbackStop,
    totalCommuteMin: best ? best.totalMin : null,
    walkMin: fallbackStop ? fallbackStop.walkMin : null,
    walkDist: fallbackStop ? fallbackStop.dist : null,
    busMinToH3: best ? best.busMinToH3 : null,
    matchedRouteIds: allReachableOptions.map((o) => o.routeId),
    eligibleRouteIds: eligibleOptions.map((o) => o.routeId),
    options: allReachableOptions,
  };
}
