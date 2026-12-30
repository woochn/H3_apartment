// Safe Storage, Formatting & Escaping Utilities
const DEFAULT_EXTERNAL_PRICES_JSON_URL =
  "https://raw.githubusercontent.com/woochn/H3_apartment/main/prices.json";

const APT_MEMO_STORAGE_KEY = "H3_APT_MEMOS";
const APT_MEMO_TAGS = ["호재", "재건축", "학군우수", "주차주의", "로열동", "임장완료", "급매주시"];
const APT_MEMO_TAG_SET = new Set(APT_MEMO_TAGS);
const APT_MEMO_MAX_TEXT_LEN = 2000;
const APT_MEMO_MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const DANGEROUS_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const _memoryStore = new Map();

function _isPlainObject(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  if (Object.prototype.toString.call(val) !== "[object Object]") return false;
  const proto = Object.getPrototypeOf(val);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function _isValidIsoDateString(val) {
  if (typeof val !== "string" || val.length < 10 || val.length > 40) return false;
  const ms = Date.parse(val);
  return Number.isFinite(ms);
}

function hasAptMemo(memo) {
  if (!memo || typeof memo !== "object") return false;
  const hasText = typeof memo.text === "string" && memo.text.trim().length > 0;
  const hasTags = Array.isArray(memo.tags) && memo.tags.length > 0;
  return hasText || hasTags;
}

function sanitizeMemoEntry(entry, strict = false) {
  if (!_isPlainObject(entry)) {
    return strict ? { ok: false, error: "메모 항목 형식이 올바르지 않습니다." } : null;
  }
  const allowedFields = new Set(["text", "tags", "updatedAt"]);
  const keys = Object.keys(entry);
  for (const k of keys) {
    if (DANGEROUS_OBJECT_KEYS.has(k) || (strict && !allowedFields.has(k))) {
      return strict ? { ok: false, error: `허용되지 않은 메모 속성(${k})이 포함되어 있습니다.` } : null;
    }
  }

  let text = "";
  if (entry.text === undefined || entry.text === null) {
    text = "";
  } else if (typeof entry.text === "string") {
    if (strict && entry.text.length > APT_MEMO_MAX_TEXT_LEN) {
      return { ok: false, error: `메모 본문은 최대 ${APT_MEMO_MAX_TEXT_LEN}자까지 지원합니다.` };
    }
    text = entry.text.slice(0, APT_MEMO_MAX_TEXT_LEN);
  } else {
    return strict ? { ok: false, error: "메모 본문은 문자열이어야 합니다." } : null;
  }

  let tags = [];
  if (entry.tags === undefined || entry.tags === null) {
    tags = [];
  } else if (Array.isArray(entry.tags)) {
    if (strict && entry.tags.length > APT_MEMO_TAGS.length) {
      return { ok: false, error: `태그는 최대 ${APT_MEMO_TAGS.length}개까지 허용됩니다.` };
    }
    const seen = new Set();
    for (const rawTag of entry.tags) {
      if (typeof rawTag !== "string") {
        if (strict) return { ok: false, error: "태그 항목은 문자열이어야 합니다." };
        continue;
      }
      if (!APT_MEMO_TAG_SET.has(rawTag)) {
        if (strict) return { ok: false, error: `허용되지 않은 태그(${rawTag})가 포함되어 있습니다.` };
        continue;
      }
      if (seen.has(rawTag)) {
        if (strict) return { ok: false, error: `중복 태그(${rawTag})가 포함되어 있습니다.` };
        continue;
      }
      seen.add(rawTag);
      tags.push(rawTag);
    }
  } else {
    return strict ? { ok: false, error: "태그는 배열이어야 합니다." } : null;
  }

  let updatedAt = new Date().toISOString();
  if (entry.updatedAt !== undefined && entry.updatedAt !== null) {
    if (_isValidIsoDateString(entry.updatedAt)) {
      updatedAt = entry.updatedAt;
    } else if (strict) {
      return { ok: false, error: "메모 저장 시각(updatedAt) 형식이 올바르지 않습니다." };
    }
  }

  const cleaned = { text, tags, updatedAt };
  if (!hasAptMemo(cleaned)) {
    return strict ? { ok: true, entry: null } : null;
  }
  return strict ? { ok: true, entry: cleaned } : cleaned;
}

function createEmptyMemoMap() {
  return Object.create(null);
}

function cloneMemoMap(memos) {
  const out = createEmptyMemoMap();
  if (!memos || typeof memos !== "object") return out;
  for (const key of Object.keys(memos)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
    const item = memos[key];
    if (hasAptMemo(item)) {
      out[key] = {
        text: String(item.text || ""),
        tags: Array.isArray(item.tags) ? item.tags.slice() : [],
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
      };
    }
  }
  return out;
}

function getContrastInk(hexColor) {
  const m = String(hexColor || "").trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return "#FFFFFF";
  const hex = m[1];
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return lum > 0.42 ? "#111827" : "#FFFFFF";
}

function readMemosFromDisk(validAptIdSet = null) {
  try {
    const ls = typeof window !== "undefined" ? window.localStorage : null;
    if (!ls) {
      return { ok: false, reason: "unavailable", memos: null };
    }
    const raw = ls.getItem(APT_MEMO_STORAGE_KEY);
    const out = createEmptyMemoMap();
    if (!raw) return { ok: true, reason: null, memos: out };
    const parsed = JSON.parse(raw);
    if (!_isPlainObject(parsed)) return { ok: true, reason: null, memos: out };
    for (const aptId of Object.keys(parsed)) {
      if (DANGEROUS_OBJECT_KEYS.has(aptId)) continue;
      if (validAptIdSet && !validAptIdSet.has(aptId)) continue;
      const clean = sanitizeMemoEntry(parsed[aptId], false);
      if (clean) out[aptId] = clean;
    }
    return { ok: true, reason: null, memos: out };
  } catch (err) {
    const name = err && err.name ? String(err.name) : "";
    return { ok: false, reason: name === "SecurityError" ? "blocked" : "unknown", memos: null };
  }
}

function loadMemos(validAptIdSet = null) {
  const disk = readMemosFromDisk(validAptIdSet);
  if (disk.ok && disk.memos) return disk.memos;
  const out = createEmptyMemoMap();
  const raw = _memoryStore.has(APT_MEMO_STORAGE_KEY) ? _memoryStore.get(APT_MEMO_STORAGE_KEY) : null;
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (!_isPlainObject(parsed)) return out;
    for (const aptId of Object.keys(parsed)) {
      if (DANGEROUS_OBJECT_KEYS.has(aptId)) continue;
      if (validAptIdSet && !validAptIdSet.has(aptId)) continue;
      const clean = sanitizeMemoEntry(parsed[aptId], false);
      if (clean) out[aptId] = clean;
    }
  } catch (_) {}
  return out;
}

function persistMemos(memos, opts = {}) {
  const atomic = Boolean(opts && opts.atomic);
  const clean = cloneMemoMap(memos);
  let raw = "{}";
  try {
    raw = JSON.stringify(clean);
  } catch (err) {
    return { ok: false, reason: "unknown", error: String(err && err.message ? err.message : err) };
  }
  if (!atomic) {
    _memoryStore.set(APT_MEMO_STORAGE_KEY, raw);
  }
  try {
    const ls = typeof window !== "undefined" ? window.localStorage : null;
    if (!ls) {
      return { ok: false, reason: "unavailable", error: "localStorage is not available" };
    }
    ls.setItem(APT_MEMO_STORAGE_KEY, raw);
    _memoryStore.set(APT_MEMO_STORAGE_KEY, raw);
    return { ok: true, reason: null };
  } catch (err) {
    const name = err && err.name ? String(err.name) : "";
    const code = err && typeof err.code === "number" ? err.code : 0;
    const reason =
      name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22 || code === 1014
        ? "quota"
        : name === "SecurityError"
        ? "blocked"
        : "unknown";
    return { ok: false, reason, error: String(err && err.message ? err.message : err) };
  }
}

/**
 * Multi-tab safe commit for one or more dirty apartments: ALWAYS reads latest disk state first
 * (even when recovering from a previous storage error!) and applies ONLY dirtyIds so another
 * tab's saved apartments are never clobbered!
 */
function persistDirtyMemos(dirtyIds, sessionMemos, validAptIdSet = null) {
  const disk = readMemosFromDisk(validAptIdSet);
  const base = disk.ok && disk.memos ? disk.memos : cloneMemoMap(sessionMemos);
  for (const id of dirtyIds) {
    if (DANGEROUS_OBJECT_KEYS.has(id)) continue;
    if (validAptIdSet && !validAptIdSet.has(id)) continue;
    const entry =
      sessionMemos && Object.prototype.hasOwnProperty.call(sessionMemos, id)
        ? sanitizeMemoEntry(sessionMemos[id], false)
        : null;
    if (entry) base[id] = entry;
    else delete base[id];
  }
  const res = persistMemos(base, { atomic: false });
  return { ...res, memos: base };
}

function persistSingleMemo(aptId, sanitizedEntry, fallbackMemos, validAptIdSet = null) {
  const sessionCopy = cloneMemoMap(fallbackMemos);
  if (sanitizedEntry) sessionCopy[aptId] = sanitizedEntry;
  else delete sessionCopy[aptId];
  return persistDirtyMemos([aptId], sessionCopy, validAptIdSet);
}

function buildMemoExportPayload(memos) {
  const cleanObj = {};
  const map = cloneMemoMap(memos);
  for (const aptId of Object.keys(map)) {
    cleanObj[aptId] = map[aptId];
  }
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    memos: cleanObj,
  };
}

function validateMemoImportPayload(rawJsonText, validAptIds, existingMemos = null) {
  if (typeof rawJsonText !== "string") {
    return { ok: false, error: "JSON 텍스트를 읽을 수 없습니다." };
  }
  if (rawJsonText.length > APT_MEMO_MAX_IMPORT_BYTES) {
    return { ok: false, error: "파일 크기가 2MB 제한을 초과합니다." };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (_) {
    return { ok: false, error: "올바른 JSON 파일이 아닙니다." };
  }
  if (!_isPlainObject(parsed)) {
    return { ok: false, error: "최상위 JSON 구조는 객체여야 합니다." };
  }
  for (const topKey of Object.keys(parsed)) {
    if (DANGEROUS_OBJECT_KEYS.has(topKey)) {
      return { ok: false, error: "허용되지 않은 키가 포함된 파일입니다." };
    }
  }
  if (parsed.version !== 1) {
    let verLabel = typeof parsed.version;
    if (typeof parsed.version === "number" || typeof parsed.version === "string" || typeof parsed.version === "boolean") {
      verLabel = String(parsed.version);
    }
    return { ok: false, error: `지원하지 않는 백업 버전입니다 (version=${verLabel}).` };
  }
  if (!_isPlainObject(parsed.memos)) {
    return { ok: false, error: "memos 객체가 없거나 형식이 올바르지 않습니다." };
  }
  if (parsed.exportedAt !== undefined && !_isValidIsoDateString(parsed.exportedAt)) {
    return { ok: false, error: "exportedAt 날짜 형식이 올바르지 않습니다." };
  }

  const validSet = validAptIds instanceof Set ? validAptIds : new Set(validAptIds || []);
  const existing = existingMemos || createEmptyMemoMap();
  const rawKeys = Object.keys(parsed.memos);
  if (validSet.size > 0 && rawKeys.length > validSet.size * 2) {
    return { ok: false, error: "메모 항목 개수가 허용 범위를 초과했습니다." };
  }

  const entries = createEmptyMemoMap();
  const unknownIds = [];
  let newCount = 0;
  let conflictCount = 0;
  let skippedEmpty = 0;

  for (const aptId of rawKeys) {
    if (DANGEROUS_OBJECT_KEYS.has(aptId)) {
      return { ok: false, error: "위험한 키 이름이 포함된 백업 파일입니다." };
    }
    const rawEntry = parsed.memos[aptId];
    const check = sanitizeMemoEntry(rawEntry, true);
    if (!check || !check.ok) {
      return { ok: false, error: `[${aptId}] ${(check && check.error) || "항목 형식 오류"}` };
    }
    if (!validSet.has(aptId)) {
      unknownIds.push(aptId);
      continue;
    }
    if (!check.entry) {
      skippedEmpty++;
      continue;
    }
    entries[aptId] = check.entry;
    if (Object.prototype.hasOwnProperty.call(existing, aptId) && hasAptMemo(existing[aptId])) {
      conflictCount++;
    } else {
      newCount++;
    }
  }

  const totalValid = Object.keys(entries).length;
  if (validSet.size > 0 && totalValid > validSet.size) {
    return { ok: false, error: "유효 단지 수를 초과했습니다." };
  }

  return {
    ok: true,
    error: null,
    entries,
    stats: {
      totalValid,
      newCount,
      conflictCount,
      unknownCount: unknownIds.length,
      unknownIds,
      skippedEmpty,
    },
  };
}

function mergeImportedMemos(existingMemos, importedEntries, mode = "keep_existing") {
  const next = cloneMemoMap(existingMemos);
  if (!importedEntries || typeof importedEntries !== "object") return next;
  for (const aptId of Object.keys(importedEntries)) {
    if (DANGEROUS_OBJECT_KEYS.has(aptId)) continue;
    const incoming = sanitizeMemoEntry(importedEntries[aptId], false);
    if (!incoming) continue;
    const exists = Object.prototype.hasOwnProperty.call(next, aptId) && hasAptMemo(next[aptId]);
    if (exists && mode === "keep_existing") continue;
    next[aptId] = incoming;
  }
  return next;
}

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
