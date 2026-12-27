// Safe Storage, Formatting & Escaping Utilities
const DEFAULT_EXTERNAL_PRICES_JSON_URL =
  "https://raw.githubusercontent.com/woochn/H3_apartment/main/prices.json";

const _memoryStore = new Map();

const safeStorage = {
  get(key, fallback = null) {
    try {
      const val = window.localStorage.getItem(key);
      if (val !== null) return val;
    } catch (_) {}
    return _memoryStore.has(key) ? _memoryStore.get(key) : fallback;
  },
  set(key, value) {
    _memoryStore.set(key, String(value));
    try {
      window.localStorage.setItem(key, String(value));
    } catch (_) {}
  },
  remove(key) {
    _memoryStore.delete(key);
    try {
      window.localStorage.removeItem(key);
    } catch (_) {}
  },
  getJson(key, fallback) {
    const raw = this.get(key, null);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  },
  setJson(key, obj) {
    try {
      this.set(key, JSON.stringify(obj));
    } catch (_) {}
  },
};

function escHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseEokText(str) {
  if (str === null || str === undefined || str === "" || str === "-") return null;
  const s = String(str).replace(/,/g, "").trim();
  if (s.includes("억")) {
    const parts = s.split("억");
    const eok = parseFloat(parts[0].trim()) || 0;
    const manMatch = (parts[1] || "").match(/\d+/);
    const man = manMatch ? parseInt(manMatch[0], 10) : 0;
    const total = Number((eok + man / 10000).toFixed(2));
    return total > 0 ? total : null;
  }
  const num = parseFloat(s);
  return Number.isFinite(num) && num > 0 ? Number(num.toFixed(2)) : null;
}

function formatEok(val, fixed = 2) {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return `${Number(val).toFixed(fixed)}억`;
}

function formatEokCompact(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  const rounded = Number(val).toFixed(2);
  return `${rounded.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}억`;
}

function formatKoreanWonDetail(eok) {
  if (eok === null || eok === undefined || !Number.isFinite(eok)) return "가격 미확인";
  const sign = eok < 0 ? "-" : "";
  const absMan = Math.round(Math.abs(eok) * 10000);
  const uk = Math.floor(absMan / 10000);
  const man = absMan % 10000;
  if (uk === 0) return `${sign}${man.toLocaleString("ko-KR")}만원`;
  if (man === 0) return `${sign}${uk}억원`;
  return `${sign}${uk}억 ${man.toLocaleString("ko-KR")}만원`;
}

function formatSpread(diffEok) {
  if (diffEok === null || diffEok === undefined || !Number.isFinite(diffEok)) return "—";
  const sign = diffEok > 0 ? "+" : diffEok < 0 ? "-" : "";
  return `${sign}${Math.abs(diffEok).toFixed(2)}억`;
}

function parseTimeToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== "string" || !hhmm.includes(":")) return null;
  const parts = hhmm.split(":");
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function formatMinutesToTime(totalMin) {
  if (totalMin === null || totalMin === undefined || !Number.isFinite(totalMin)) return "—";
  const wrapped = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function addMinutesToTime(hhmm, deltaMin) {
  const base = parseTimeToMinutes(hhmm);
  if (base === null) return hhmm || "—";
  return formatMinutesToTime(base + Number(deltaMin || 0));
}

function getNaverLandUrl(apt) {
  if (apt && apt.naverHscpNo) {
    return `https://new.land.naver.com/complexes/${encodeURIComponent(apt.naverHscpNo)}`;
  }
  return `https://new.land.naver.com/search?sk=${encodeURIComponent(apt?.name || "")}`;
}

function getNaverMapUrl(dong, aptName) {
  return `https://map.naver.com/p/search/${encodeURIComponent(`${dong || ""} ${aptName || ""}`.trim())}`;
}

function getShortAreaLabel(areaId) {
  const found = (typeof LIVING_AREAS !== "undefined" ? LIVING_AREAS : []).find((a) => a.id === areaId);
  return found ? found.label : areaId || "";
}
