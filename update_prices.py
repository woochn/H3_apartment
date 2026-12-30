#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
삼성전자 H3 화성캠퍼스 셔틀 아파트 실거래가 & 네이버 호가 수집기 (V2)
-------------------------------------------------------------------------
1. data/static_apartments.json 단일 원본에서 분석 대상 단지(158개) 로드
2. 국토교통부 실거래가 공개시스템 (rt.molit.go.kr & OpenAPI) -> 최근 실거래가·이력·면적 일치 여부 수집
3. 네이버 부동산 모바일 API (m.land.naver.com) -> 원본/보정 호가 및 매물 수 수집
4. prices.json 저장 + index.html 내장 스냅샷 원자적 주입 및 동일성 검증

사용법:
  python3 update_prices.py --no-push        # prices.json 저장 및 index.html 스냅샷 갱신 (GitHub Actions 표준)
  python3 update_prices.py                  # 로컬 수집·주입 (안전 기본값: 원격 푸시 생략)
  python3 update_prices.py --push           # 명시적 수동 푸시 (pull --rebase -X theirs 미사용)
"""

from __future__ import annotations

import argparse
import base64
import datetime
import http.cookiejar
import json
import math
import os
import random
import re
import statistics
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from build_html import BASE_DIR, atomic_write_text, inject_prices_into_html

KST = datetime.timezone(datetime.timedelta(hours=9))
ROLLING_ANALYTICS_DAYS = 364  # start = today - 364d (inclusive => exact 365 calendar days)
ROLLING_ANALYTICS_MONTHS = 12
AREA_COHORT_TOLERANCE_M2 = 3.0


def get_kst_now() -> datetime.datetime:
    return datetime.datetime.now(KST)


def get_rolling_365_bounds(today: Optional[datetime.date] = None) -> Tuple[datetime.date, datetime.date]:
    """양쪽 경계 포함 정확히 365일(today - 364d ~ today) 구간 반환."""
    end = today or get_kst_now().date()
    start = end - datetime.timedelta(days=ROLLING_ANALYTICS_DAYS)
    return start, end


def get_rolling_years(today: Optional[datetime.date] = None) -> List[str]:
    """롤링 365일 구간이 걸치는 모든 연도(최신순) 반환."""
    start, end = get_rolling_365_bounds(today)
    return [str(y) for y in range(end.year, start.year - 1, -1)]


def get_rolling_deal_ymds(today: Optional[datetime.date] = None) -> List[str]:
    """롤링 365일 구간이 걸치는 모든 YYYYMM(최신순, 최대 13개월) 반환."""
    start, end = get_rolling_365_bounds(today)
    ymds: List[str] = []
    cur = end.year * 12 + (end.month - 1)
    first = start.year * 12 + (start.month - 1)
    while cur >= first:
        y, m = divmod(cur, 12)
        ymds.append(f"{y:04d}{m + 1:02d}")
        cur -= 1
    return ymds


def load_apartment_targets(static_path: str | Path | None = None) -> List[Dict[str, Any]]:
    """data/static_apartments.json 단일 원본에서 수집용 타겟 리스트를 생성."""
    path = Path(static_path) if static_path else (BASE_DIR / "data/static_apartments.json")
    raw_list = json.loads(path.read_text(encoding="utf-8"))
    targets: List[Dict[str, Any]] = []
    for a in raw_list:
        c = a["collector"]
        ex_areas = [
            float(x) for x in (a.get("exclusiveAreasM2") or [])
            if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) and x > 0
        ]
        item: Dict[str, Any] = {
            "id": a["id"],
            "name": a["name"],
            "dong": a.get("dong", ""),
            "molit_led": c["molit_led"],
            "molit_code": c.get("molit_code", ""),
            "naver_hscp_no": a.get("naverHscpNo", ""),
            "lat": float(a["lat"]),
            "lng": float(a["lng"]),
            "area_min": float(c["area_min"]),
            "area_max": float(c["area_max"]),
            "exclusive_areas_m2": ex_areas,
            "target_pyeong": c.get("target_pyeong") or a.get("sizeText", ""),
        }
        if c.get("molit_kw"):
            item["molit_kw"] = c["molit_kw"]
        targets.append(item)
    return targets


APARTMENT_TARGETS: List[Dict[str, Any]] = load_apartment_targets()


def parse_korean_price_to_man(raw: Optional[str]) -> Optional[int]:
    """'6<em class=...>억</em> 8,500', '5.5억' 또는 '53,500' 형태를 만원 단위 정수로 변환."""
    if raw is None or isinstance(raw, bool):
        return None
    clean = re.sub(r"<[^>]+>", "", str(raw)).strip()
    if not clean or clean in {"0", "-", "null", "None"}:
        return None

    if "억" in clean:
        parts = clean.split("억")
        eok_str = parts[0].replace(",", "").strip() or "0"
        try:
            eok = float(eok_str)
        except ValueError:
            return None
        if not math.isfinite(eok) or eok < 0:
            return None
        man_str = parts[1].replace(",", "").strip() if len(parts) > 1 else ""
        man = int(man_str) if man_str.isdigit() else 0
        total_man = int(round(eok * 10000.0)) + man
        return total_man if total_man > 0 else None
    else:
        num_str = clean.replace(",", "").strip()
        if num_str.isdigit():
            val = int(num_str)
            return val if val > 0 else None
    return None


def man_to_eok(man: Optional[int]) -> Optional[float]:
    if man is None or man <= 0:
        return None
    return round(man / 10000.0, 2)


def parse_korean_price_to_eok(raw: Optional[str]) -> Optional[float]:
    """'6<em class=...>억</em> 8,500', '5.5억' 또는 '53,500' 형태를 억 단위 float로 변환."""
    man = parse_korean_price_to_man(raw)
    return man_to_eok(man)


_EXPLICIT_ZERO_RE = re.compile(r"^[+-]?0+(?:\.0+)?$")
_QUERY_SECRET_RE = re.compile(
    r"(?i)(serviceKey|apiKey|access_token|token|authorization)=([^&\s'\"<>]+)"
)
_BEARER_SECRET_RE = re.compile(r"(?i)(Bearer|Basic)(?:\s+|%20|\+)[^&\s'\"<>]+")
_FETCHED_TS_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:[+-]\d{2}:?\d{2}|Z)?)?$"
)


def _is_valid_fetched_timestamp(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    m = _FETCHED_TS_RE.match(val.strip())
    if not m:
        return False
    try:
        datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return False
    if m.group(4) is not None:
        hh, mm = int(m.group(4)), int(m.group(5))
        ss = int(m.group(6)) if m.group(6) is not None else 0
        if not (0 <= hh <= 23 and 0 <= mm <= 59 and 0 <= ss <= 59):
            return False
    return True


def _is_explicit_zero_rent(val: Any) -> bool:
    """월세 금액이 명시적인 숫자 0 형식일 때만 True (None/빈문자열/'-'/'1e-500' 등은 False)."""
    if val is None or isinstance(val, bool):
        return False
    if isinstance(val, int):
        return val == 0
    if isinstance(val, float):
        return math.isfinite(val) and val == 0.0
    s = str(val).replace(",", "").strip()
    return bool(_EXPLICIT_ZERO_RE.match(s))


def _lower_percent_escapes(s: str) -> str:
    return re.sub(r"%[0-9A-F]{2}", lambda m: m.group(0).lower(), s)


def _redact_secret(msg: Any, *secrets: Optional[str]) -> str:
    """오류 로그에서 Bearer/Basic 헤더·쿼리파라미터·원본·URL인코딩(대소문자/슬래시 보존 포함) 인증키를 일괄 제거."""
    text = str(msg)
    # Authorization=Bearer <key> 패턴에서 <key> 잔존 방지를 위해 Bearer/Basic 치환을 선행 실행
    text = _BEARER_SECRET_RE.sub(r"\1 [REDACTED]", text)
    text = _QUERY_SECRET_RE.sub(r"\1=[REDACTED]", text)
    for sec in secrets:
        if not sec:
            continue
        raw_variants = {
            sec,
            urllib.parse.quote(sec, safe=""),
            urllib.parse.quote(sec, safe="/"),
            urllib.parse.quote(sec, safe="/+="),
            urllib.parse.quote_plus(sec),
            urllib.parse.unquote(sec),
            urllib.parse.unquote_plus(sec),
        }
        all_variants = set(raw_variants)
        for v in raw_variants:
            if "%" in v:
                all_variants.add(_lower_percent_escapes(v))
        for v in sorted(all_variants, key=len, reverse=True):
            if v:
                text = text.replace(v, "[REDACTED]")
    return text


def format_eok(val: Optional[float]) -> str:
    if val is None:
        return "-"
    return f"{val:.2f}".rstrip("0").rstrip(".") + "억"


_THREAD_LOCAL = threading.local()
_OPENAPI_ITEMS_CACHE: Dict[Tuple[str, str, str], Optional[List[Dict[str, str]]]] = {}
_OPENAPI_CACHE_LOCK = threading.Lock()
_RESOLVED_CODE_CACHE: Dict[str, Optional[str]] = {}
_CLAIMED_MOLIT_CODES: Dict[str, str] = {}
_RESOLVED_CODE_LOCK = threading.Lock()


class _MolitWebGuard:
    """rt.molit.go.kr 과호출(WAF 차단) 방지용 전역 속도 제한기 + 서킷 브레이커."""

    def __init__(self, min_interval_sec: float = 0.55, max_consecutive_failures: int = 8):
        self._lock = threading.Lock()
        self._min_interval = min_interval_sec
        self._max_failures = max_consecutive_failures
        self._last_req_ts = 0.0
        self._consecutive_failures = 0
        self._tripped = False

    def is_tripped(self) -> bool:
        with self._lock:
            return self._tripped

    def trip(self, reason: str = "") -> None:
        with self._lock:
            if not self._tripped and reason:
                print(f"[경고] rt.molit.go.kr 웹 조회 일시 중단 ({reason}) — OpenAPI 폴백 전환")
            self._tripped = True

    def reset(self) -> None:
        with self._lock:
            self._last_req_ts = 0.0
            self._consecutive_failures = 0
            self._tripped = False

    def wait_slot(self) -> bool:
        with self._lock:
            if self._tripped:
                return False
            now = time.monotonic()
            target_gap = self._min_interval + random.uniform(0.03, 0.12)
            wait = target_gap - (now - self._last_req_ts)
            if wait > 0:
                time.sleep(wait)
            self._last_req_ts = time.monotonic()
            return True

    def record_success(self) -> None:
        with self._lock:
            self._consecutive_failures = 0

    def record_failure(self) -> None:
        with self._lock:
            self._consecutive_failures += 1
            if self._consecutive_failures >= self._max_failures:
                if not self._tripped:
                    print("[경고] rt.molit.go.kr 연속 연결 실패 감지 — 서킷 브레이커 활성화 (OpenAPI 폴백 전환)")
                self._tripped = True


_MOLIT_WEB_GUARD = _MolitWebGuard()


def _clean_zero(val: float) -> float:
    return 0.0 if val == 0 else val


def _parse_deal_date(date_str: Optional[str]) -> Optional[datetime.date]:
    if not date_str:
        return None
    s = str(date_str).strip()
    m = re.match(r"^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})$", s)
    if not m:
        return None
    try:
        return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def _deal_sort_key(d: Dict[str, Any]) -> Tuple[str, int, str, float]:
    price_man = d.get("_priceMan")
    if price_man is None:
        price_man = int(round(float(d.get("priceEok") or 0.0) * 10000.0))
    return (
        str(d.get("date") or ""),
        int(price_man),
        str(d.get("floor") or ""),
        float(d.get("areaM2") or 0.0),
    )


def _strip_internal_deal_fields(deals: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [{k: v for k, v in d.items() if not k.startswith("_")} for d in deals]


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def _norm_apt_name(s: Optional[str]) -> str:
    return re.sub(r"[^0-9A-Za-z가-힣]", "", str(s or "")).upper()


def _extract_complex_numbers(s: str, *, allow_trailing_digit_as_cha: bool = False) -> Tuple[Optional[str], Optional[str]]:
    text = str(s or "")
    danji_m = re.search(r"(\d+)\s*단지", text)
    cha_m = re.search(r"(\d+)\s*차", text)
    danji = danji_m.group(1) if danji_m else None
    cha = cha_m.group(1) if cha_m else None
    if allow_trailing_digit_as_cha and cha is None and danji is None:
        cleaned = re.sub(r"\([^)]*\)", "", text).strip()
        tail_m = re.search(r"[가-힣A-Za-z](\d{1,2})$", cleaned)
        if tail_m:
            cha = tail_m.group(1)
    return danji, cha


# 공식 국토부 단지명 표기에 단지번호 대신 동번호가 기재된 검증 완료 예외(target_id, molit_code)
_VERIFIED_DANJI_CODE_ALIASES = {
    ("apt41", "20057295"),  # 영통마젤란21(2단지) == 국토부 마젤란21(1101동), 망포동 509-1
}


def _effective_target_kw(target: Dict[str, Any]) -> str:
    """웹·OpenAPI 공용 키워드 정규화: 단지명에 차수가 있고 kw에 숫자가 없으면 차수 결합."""
    raw = (target.get("molit_kw") or target["name"].split()[0][:4]).replace(" ", "").upper()
    _t_danji, t_cha = _extract_complex_numbers(target["name"])
    if t_cha and not any(ch.isdigit() for ch in raw):
        raw = f"{raw}{t_cha}"
    return raw


def _complex_numbers_compatible(
    target_name: str,
    cand_name: str,
    *,
    target_id: str = "",
    cand_code: str = "",
) -> bool:
    """대상에 명시된 단지번호/차수는 후보에도 필수 요구(검증된 별칭 예외만 허용)."""
    if target_id and cand_code and (target_id, cand_code) in _VERIFIED_DANJI_CODE_ALIASES:
        return True
    t_danji, t_cha = _extract_complex_numbers(target_name)
    c_danji, c_cha = _extract_complex_numbers(cand_name, allow_trailing_digit_as_cha=bool(t_cha))
    if t_danji is not None and c_danji != t_danji:
        return False
    if t_cha is not None and c_cha != t_cha:
        return False
    if t_danji is None and c_danji is not None:
        return False
    if t_cha is None and c_cha is not None:
        return False
    return True


def _to_float(val: Any) -> Optional[float]:
    if val is None or val == "":
        return None
    try:
        return float(str(val).replace(",", "").strip())
    except (ValueError, TypeError):
        return None


def _retry_with_backoff(
    fn: Callable[[], Any],
    max_attempts: int = 4,
    base_delay: float = 0.6,
    label: str = "HTTP",
) -> Any:
    """429, 5xx, 일시적 네트워크 타임아웃에 지수 백오프 + 지터 재시도."""
    last_exc: Optional[Exception] = None
    for attempt in range(max_attempts):
        try:
            return fn()
        except urllib.error.HTTPError as e:
            last_exc = e
            retryable = e.code == 429 or 500 <= e.code < 600
            if retryable and attempt < max_attempts - 1:
                sleep_s = base_delay * (2 ** attempt) + random.uniform(0.05, 0.35)
                time.sleep(sleep_s)
                continue
            raise
        except (urllib.error.URLError, TimeoutError, OSError, ET.ParseError, RuntimeError) as e:
            last_exc = e
            if attempt < max_attempts - 1:
                sleep_s = base_delay * (2 ** attempt) + random.uniform(0.05, 0.35)
                time.sleep(sleep_s)
                continue
            raise
    if last_exc:
        raise last_exc
    raise RuntimeError(f"{label} 요청 실패")


def get_recent_deal_ymds(months: int = ROLLING_ANALYTICS_MONTHS) -> List[str]:
    """KST 오늘 날짜 기준으로 최근 N개월의 YYYYMM 목록을 최신순으로 반환."""
    today = get_kst_now().date()
    ymds: List[str] = []
    total_months = today.year * 12 + (today.month - 1)
    for i in range(months):
        ym = total_months - i
        y, m = divmod(ym, 12)
        ymds.append(f"{y:04d}{m + 1:02d}")
    return ymds


def create_molit_opener(strict: bool = False):
    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    opener.addheaders = [
        ("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"),
        ("Referer", "https://rt.molit.go.kr/pt/gis/gis.do"),
        ("X-Requested-With", "XMLHttpRequest"),
    ]
    if _MOLIT_WEB_GUARD.is_tripped():
        if strict:
            raise RuntimeError("rt.molit.go.kr 서킷 브레이커 활성화 상태")
        return opener
    try:
        if _MOLIT_WEB_GUARD.wait_slot():
            _retry_with_backoff(
                lambda: opener.open("https://rt.molit.go.kr/pt/gis/gis.do", timeout=10).read(),
                max_attempts=2,
                label="molit_session",
            )
            _MOLIT_WEB_GUARD.record_success()
    except Exception as e:
        _MOLIT_WEB_GUARD.record_failure()
        print(f"[경고] 국토부 세션 초기화 실패: {type(e).__name__}")
        if strict:
            raise RuntimeError(f"국토부 세션 초기화 실패: {type(e).__name__}") from None
    return opener


def _get_thread_molit_opener():
    opener = getattr(_THREAD_LOCAL, "molit_opener", None)
    if opener is None:
        opener = create_molit_opener()
        _THREAD_LOCAL.molit_opener = opener
    return opener


def _molit_web_post_json(opener, url: str, form: Dict[str, str], label: str) -> Dict[str, Any]:
    if not _MOLIT_WEB_GUARD.wait_slot():
        raise RuntimeError(f"rt.molit.go.kr 서킷 브레이커 차단 ({label})")
    data = urllib.parse.urlencode(form).encode("utf-8")
    try:
        raw_bytes = _retry_with_backoff(
            lambda: opener.open(url, data=data, timeout=14).read(),
            max_attempts=3,
            base_delay=2.0,
            label=label,
        )
        parsed = json.loads(raw_bytes.decode("utf-8"))
        if isinstance(parsed, dict) and parsed.get("error") is not None:
            err_txt = str(parsed.get("error")).strip()
            if "조회횟수" in err_txt or "비정상적인 접근" in err_txt:
                _MOLIT_WEB_GUARD.trip("단시간 조회횟수 제한 감지")
            else:
                _MOLIT_WEB_GUARD.record_failure()
            raise RuntimeError(f"rt.molit.go.kr 오류 응답 ({label}): {err_txt}")
        _MOLIT_WEB_GUARD.record_success()
        return parsed
    except RuntimeError:
        raise
    except Exception:
        _MOLIT_WEB_GUARD.record_failure()
        raise


def _build_danji_search_keywords(target: Dict[str, Any]) -> List[str]:
    kws: List[str] = []
    raw_kw = (target.get("molit_kw") or "").strip()
    if raw_kw:
        kws.append(raw_kw)
    name_clean = re.sub(r"\([^)]*\)", "", target["name"]).strip()
    if name_clean and name_clean not in kws:
        kws.append(name_clean)
    for tok in re.split(r"[\s·-]+", name_clean):
        if len(tok) >= 2 and tok not in kws:
            kws.append(tok)
    if len(raw_kw) >= 4 and raw_kw[:4] not in kws:
        kws.append(raw_kw[:4])
    return kws[:2]


def _extract_jibun_hint(name: str) -> Optional[str]:
    m = re.search(r"\((\d+(?:-\d+)?)\)", str(name or ""))
    return m.group(1) if m else None


def _seed_claimed_molit_codes(targets: List[Dict[str, Any]]) -> None:
    with _RESOLVED_CODE_LOCK:
        _RESOLVED_CODE_CACHE.clear()
        _CLAIMED_MOLIT_CODES.clear()
        for t in targets:
            sc = str(t.get("molit_code") or "").strip()
            if sc:
                _CLAIMED_MOLIT_CODES[sc] = t["id"]


def resolve_molit_code(opener, target: Dict[str, Any], year: str) -> Optional[str]:
    """static_apartments.json에 molit_code가 없는 단지를 rt.molit.go.kr ptDanjiList.do로 엄격 매칭."""
    if target.get("molit_code"):
        return str(target["molit_code"])
    aid = target["id"]
    with _RESOLVED_CODE_LOCK:
        if aid in _RESOLVED_CODE_CACHE:
            return _RESOLVED_CODE_CACHE[aid]

    if _MOLIT_WEB_GUARD.is_tripped():
        return None

    t_norm = _norm_apt_name(re.sub(r"\([^)]*\)", "", target["name"]))
    kw_norm = _norm_apt_name(_effective_target_kw(target))
    jibun_hint = _extract_jibun_hint(target["name"])

    # 모든 검색 키워드 후보를 먼저 종합 (첫 키워드 즉시 확정 금지)
    all_cands_by_code: Dict[str, Dict[str, Any]] = {}
    for kw in _build_danji_search_keywords(target):
        if _MOLIT_WEB_GUARD.is_tripped():
            break
        try:
            res = _molit_web_post_json(
                opener,
                "https://rt.molit.go.kr/pt/gis/ptDanjiList.do",
                {
                    "srhThingSecd": "A",
                    "srhYear": year,
                    "srhLadSecd": "1",
                    "srhLedCd": target["molit_led"],
                    "srhRoadCd": "",
                    "srhBldgNm": kw,
                    "pageIndex": "1",
                    "mobileAt": "N",
                },
                label=f"molit_danji:{aid}:{kw}",
            )
        except Exception:
            break

        if not isinstance(res, dict) or res.get("error") is not None:
            continue
        for c in (res.get("danjiList") or []):
            if not isinstance(c, dict):
                continue
            code = str(c.get("aprpnHsmpCode") or "").strip()
            if code and code not in all_cands_by_code:
                all_cands_by_code[code] = c

    scored: List[Tuple[Tuple[int, int, float], str, str]] = []
    for code, c in all_cands_by_code.items():
        la = _to_float(c.get("la"))
        lo = _to_float(c.get("lo"))
        if la is None or lo is None:
            continue
        dist = _haversine_m(target["lat"], target["lng"], la, lo)
        c_name = str(c.get("aprpnHsmpNm") or "")
        cn = _norm_apt_name(c_name)
        c_mnnm = str(c.get("mnnm") or "").strip()

        # 대상에 명시된 단지/차수 번호 필수 요구 + 명시적 제외 규칙 거리 무관 적용
        if not _complex_numbers_compatible(target["name"], c_name, target_id=aid, cand_code=code):
            continue
        if target.get("molit_kw") and not _is_partial_match_allowed(kw_norm, cn):
            if (aid, code) not in _VERIFIED_DANJI_CODE_ALIASES:
                continue

        # 지번 힌트('(1184)' 등)가 있으면 후보 지번(mnnm)과 불일치 시 거부
        jibun_exact = False
        if jibun_hint:
            if c_mnnm and c_mnnm != jibun_hint:
                continue
            jibun_exact = (c_mnnm == jibun_hint)

        # 이름 일치 필수 (웹/OpenAPI 통일 규칙 적용)
        if len(kw_norm) <= 3:
            exact_name = bool(cn) and (cn in (kw_norm, f"{kw_norm}차", f"{kw_norm}아파트", t_norm))
            name_hit = exact_name or ((aid, code) in _VERIFIED_DANJI_CODE_ALIASES)
        else:
            exact_name = bool(cn) and (cn == kw_norm or cn == t_norm)
            name_hit = (
                exact_name
                or _is_partial_match_allowed(kw_norm, cn)
                or (bool(cn) and len(cn) >= 4 and cn in t_norm)
                or (bool(t_norm) and len(t_norm) >= 4 and t_norm in cn)
                or ((aid, code) in _VERIFIED_DANJI_CODE_ALIASES)
            )
        if not name_hit:
            continue

        max_dist = 1000.0 if jibun_exact else (650.0 if len(kw_norm) > 3 else 250.0)
        if dist <= max_dist:
            rank = (0 if jibun_exact else (1 if exact_name else 2), 0 if dist <= 300 else 1, dist)
            scored.append((rank, code, c_name))

    scored.sort()
    best_code: Optional[str] = None
    with _RESOLVED_CODE_LOCK:
        for _rank, cand_code, cand_name in scored:
            existing_owner = _CLAIMED_MOLIT_CODES.get(cand_code)
            if existing_owner and existing_owner != aid:
                print(
                    f"  [경고] MOLIT 코드 충돌 차단: {aid}({target['name']}) -> "
                    f"{cand_code}({cand_name})는 이미 {existing_owner}에 배정됨"
                )
                continue
            best_code = cand_code
            _CLAIMED_MOLIT_CODES[cand_code] = aid
            break
        _RESOLVED_CODE_CACHE[aid] = best_code
    return best_code


def _extract_deal_man(d: Dict[str, Any]) -> Optional[int]:
    pm = d.get("_priceMan")
    if isinstance(pm, int) and not isinstance(pm, bool) and pm > 0:
        return pm
    raw_amt = d.get("rawAmount")
    if raw_amt:
        parsed = parse_korean_price_to_man(raw_amt)
        if parsed:
            return parsed
    pe = d.get("priceEok")
    if isinstance(pe, (int, float)) and not isinstance(pe, bool) and math.isfinite(pe) and pe > 0:
        return int(round(float(pe) * 10000.0))
    return None


def _extract_raw_area(d: Dict[str, Any]) -> Optional[float]:
    raw_a = d.get("_rawAreaM2")
    if isinstance(raw_a, (int, float)) and not isinstance(raw_a, bool) and math.isfinite(raw_a) and raw_a > 0:
        return float(raw_a)
    a = d.get("areaM2")
    if isinstance(a, (int, float)) and not isinstance(a, bool) and math.isfinite(a) and a > 0:
        return float(a)
    return None


def select_analytics_area_cohort(
    deals_1y: List[Dict[str, Any]],
    exclusive_areas_m2: Optional[List[float]] = None,
    *,
    deal_area_matched: bool = True,
    tolerance_m2: float = AREA_COHORT_TOLERANCE_M2,
) -> Tuple[Optional[float], bool, List[Dict[str, Any]]]:
    """혼합 면적 왜곡 방지를 위해 지정 exclusiveAreasM2(±3㎡, 반올림 전 원본 면적 기준) 대표군만 확정."""
    if not deal_area_matched or not deals_1y:
        return None, False, []

    ex_list = [
        float(a) for a in (exclusive_areas_m2 or [])
        if isinstance(a, (int, float)) and not isinstance(a, bool) and math.isfinite(a) and a > 0
    ]
    if not ex_list:
        return None, False, []

    best_choice: Optional[Tuple[int, int, float, List[Dict[str, Any]]]] = None
    for idx, target_m2 in enumerate(ex_list):
        cohort = [
            d for d in deals_1y
            if (raw_a := _extract_raw_area(d)) is not None
            and abs(raw_a - target_m2) <= tolerance_m2
        ]
        if cohort:
            key = (len(cohort), -idx)
            if best_choice is None or key > (best_choice[0], best_choice[1]):
                best_choice = (len(cohort), -idx, round(target_m2, 1), cohort)

    if best_choice is not None:
        return best_choice[2], True, best_choice[3]

    # 지정 면적군 외 임의 면적 승격 금지
    return None, False, []


def empty_price_analytics(
    *,
    analytics_comparable: bool = False,
    analytics_area_m2: Optional[float] = None,
) -> Dict[str, Any]:
    return {
        "windowMonths": ROLLING_ANALYTICS_MONTHS,
        "analyticsComparable": bool(analytics_comparable),
        "analyticsAreaM2": analytics_area_m2,
        "dealCount1y": 0,
        "avg1yEok": None,
        "min1yEok": None,
        "peak1yEok": None,
        "vsPeakPct": None,
        "isNewHigh1y": False,
        "latestDeltaEok": None,
        "latestDeltaPct": None,
        "monthlyTrend": [],
    }


def compute_price_analytics(
    history: List[Dict[str, Any]],
    *,
    today: Optional[datetime.date] = None,
    deal_area_matched: bool = True,
    exclusive_areas_m2: Optional[List[float]] = None,
    window_complete: bool = True,
    used_previous: bool = False,
) -> Dict[str, Any]:
    """롤링 365일(today-364d~today) 동일 면적군 기반 고도화 분석 지표(priceAnalytics) 산출."""
    start_date, end_date = get_rolling_365_bounds(today)

    valid_history: List[Dict[str, Any]] = []
    for d in history:
        if not isinstance(d, dict):
            continue
        p_man = _extract_deal_man(d)
        if p_man is None or p_man <= 0:
            continue
        dt = _parse_deal_date(d.get("date"))
        if dt is None or dt > end_date:
            continue
        rec = dict(d)
        rec["_priceMan"] = p_man
        rec["_parsedDate"] = dt
        valid_history.append(rec)

    sorted_history = sorted(valid_history, key=_deal_sort_key, reverse=True)
    deals_1y_all = [d for d in sorted_history if start_date <= d["_parsedDate"] <= end_date]

    analytics_area_m2, area_comparable, cohort = select_analytics_area_cohort(
        deals_1y_all,
        exclusive_areas_m2,
        deal_area_matched=deal_area_matched,
    )
    comparable = bool(area_comparable and window_complete)
    if not comparable or not cohort:
        return empty_price_analytics(
            analytics_comparable=False,
            analytics_area_m2=None,
        )

    deal_count_1y = len(cohort)
    mans_1y = [int(d["_priceMan"]) for d in cohort]
    avg_1y_man = statistics.mean(mans_1y)
    avg_1y = round(avg_1y_man / 10000.0, 2)

    peak_man = max(mans_1y)
    peak_deal = max(
        (d for d in cohort if int(d["_priceMan"]) == peak_man),
        key=lambda d: str(d.get("date") or ""),
    )
    peak_1y = man_to_eok(peak_man)
    peak_1y_date = str(peak_deal.get("date") or "") or None
    peak_1y_floor = str(peak_deal.get("floor") or "-")

    min_man = min(mans_1y)
    min_deal = max(
        (d for d in cohort if int(d["_priceMan"]) == min_man),
        key=lambda d: str(d.get("date") or ""),
    )
    min_1y = man_to_eok(min_man)
    min_1y_date = str(min_deal.get("date") or "") or None

    latest_date = str(cohort[0].get("date") or "")
    latest_day_deals = [d for d in cohort if str(d.get("date") or "") == latest_date]
    earlier_deals = [d for d in cohort if str(d.get("date") or "") < latest_date]
    latest_day_mans = [int(d["_priceMan"]) for d in latest_day_deals]
    latest_unambiguous = len(set(latest_day_mans)) == 1

    latest_1y_eok = man_to_eok(latest_day_mans[0]) if latest_unambiguous else None
    latest_1y_date = latest_date or None
    latest_raw_area = _extract_raw_area(cohort[0])
    latest_1y_area_m2 = round(latest_raw_area, 1) if latest_raw_area is not None else None

    vs_peak_pct: Optional[float] = None
    is_new_high_1y = False
    latest_delta_eok: Optional[float] = None
    latest_delta_man: Optional[int] = None
    latest_delta_pct: Optional[float] = None
    prior_deal_date: Optional[str] = None

    if deal_count_1y >= 2 and earlier_deals and latest_unambiguous:
        latest_man = latest_day_mans[0]
        prior_peak_man = max(int(d["_priceMan"]) for d in earlier_deals)
        if peak_man > 0:
            vs_peak_pct = _clean_zero(round(((latest_man / peak_man) - 1.0) * 100.0, 1))
        is_new_high_1y = bool((not used_previous) and (latest_man > prior_peak_man))

        prior_date = str(earlier_deals[0].get("date") or "")
        prior_day_deals = [d for d in earlier_deals if str(d.get("date") or "") == prior_date]
        prior_day_mans = [int(d["_priceMan"]) for d in prior_day_deals]
        if len(set(prior_day_mans)) == 1:
            prior_man = prior_day_mans[0]
            if prior_man > 0:
                latest_delta_man = latest_man - prior_man
                latest_delta_eok = _clean_zero(round(latest_delta_man / 10000.0, 2))
                latest_delta_pct = _clean_zero(round((latest_delta_man / prior_man) * 100.0, 1))
                prior_deal_date = prior_date

    # 월별 평균 추이 (오래된순 -> 최신순, 당월 포함 최근 12개 달력 월 중 거래 존재 월)
    by_ym: Dict[str, List[int]] = {}
    for d in cohort:
        d_str = str(d.get("date") or "")
        if len(d_str) >= 7 and d_str[4] == ".":
            ym = d_str[:7]
            by_ym.setdefault(ym, []).append(int(d["_priceMan"]))

    total_end_m = end_date.year * 12 + (end_date.month - 1)
    min_trend_m = total_end_m - (ROLLING_ANALYTICS_MONTHS - 1)
    min_y, min_m0 = divmod(min_trend_m, 12)
    min_ym_str = f"{min_y:04d}.{min_m0 + 1:02d}"

    monthly_trend: List[Dict[str, Any]] = []
    for ym in sorted(k for k in by_ym.keys() if k >= min_ym_str)[-ROLLING_ANALYTICS_MONTHS:]:
        ms = by_ym[ym]
        monthly_trend.append({
            "ym": ym,
            "avgEok": round(statistics.mean(ms) / 10000.0, 2),
            "count": len(ms),
        })

    pa_out: Dict[str, Any] = {
        "windowMonths": ROLLING_ANALYTICS_MONTHS,
        "analyticsComparable": True,
        "analyticsAreaM2": analytics_area_m2,
        "dealCount1y": deal_count_1y,
        "avg1yEok": avg_1y,
        "min1yEok": min_1y,
        "min1yMan": min_man,
        "min1yDate": min_1y_date,
        "peak1yEok": peak_1y,
        "peak1yMan": peak_man,
        "peak1yDate": peak_1y_date,
        "peak1yFloor": peak_1y_floor,
        "vsPeakPct": vs_peak_pct,
        "isNewHigh1y": is_new_high_1y,
        "latestDeltaEok": latest_delta_eok,
        "latestDeltaPct": latest_delta_pct,
        "monthlyTrend": monthly_trend,
    }
    if latest_1y_eok is not None:
        pa_out["latest1yEok"] = latest_1y_eok
    if latest_1y_date is not None:
        pa_out["latest1yDate"] = latest_1y_date
    if latest_1y_area_m2 is not None:
        pa_out["latest1yAreaM2"] = latest_1y_area_m2
    if latest_delta_man is not None:
        pa_out["latestDeltaMan"] = latest_delta_man
    if prior_deal_date is not None:
        pa_out["priorDealDate"] = prior_deal_date
    return pa_out


def _summarize_deal_history(
    history: List[Dict[str, Any]],
    total_count: Optional[int] = None,
    *,
    area_matched: bool = True,
    source_type: str = "molit_web",
    fetch_ok: bool = True,
    failed_months: Optional[List[str]] = None,
    today: Optional[datetime.date] = None,
    exclusive_areas_m2: Optional[List[float]] = None,
    window_complete: bool = True,
) -> Dict[str, Any]:
    start_date, end_date = get_rolling_365_bounds(today)
    clean_history = []
    for d in history:
        p_man = _extract_deal_man(d)
        dt = _parse_deal_date(d.get("date"))
        if p_man is None or p_man <= 0 or dt is None or dt > end_date:
            continue
        rec = dict(d)
        rec["_priceMan"] = p_man
        clean_history.append(rec)

    sorted_history = sorted(clean_history, key=_deal_sort_key, reverse=True)
    recent_5 = sorted_history[:5]
    recent_mans = [int(h["_priceMan"]) for h in recent_5]
    analytics = compute_price_analytics(
        sorted_history,
        today=end_date,
        deal_area_matched=area_matched,
        exclusive_areas_m2=exclusive_areas_m2,
        window_complete=window_complete,
        used_previous=False,
    )
    deals_1y_total = sum(
        1 for d in sorted_history
        if (dt := _parse_deal_date(d.get("date"))) is not None and start_date <= dt <= end_date
    )
    # 365일 밖 과거 거래를 연간 건수로 오표기하지 않음
    deals_year_count = (
        analytics["dealCount1y"]
        if analytics["analyticsComparable"]
        else deals_1y_total
    )
    public_recent_5 = _strip_internal_deal_fields(recent_5)
    return {
        "totalDealsYear": deals_year_count,
        "latestDeal": public_recent_5[0] if public_recent_5 else None,
        "recentAvgEok": round(statistics.mean(recent_mans) / 10000.0, 2) if recent_mans else None,
        "recentMinEok": man_to_eok(min(recent_mans)) if recent_mans else None,
        "recentMaxEok": man_to_eok(max(recent_mans)) if recent_mans else None,
        "recentDeals": public_recent_5,
        "priceAnalytics": analytics,
        "dealAreaMatched": area_matched,
        "tradeWindowComplete": bool(window_complete and fetch_ok),
        "sourceType": source_type,
        "fetchOk": fetch_ok,
        "failedMonths": failed_months or [],
    }


def _validate_molit_web_rows(rows: List[Any], *, delng_secd: str, target_id: str, year: str) -> List[Dict[str, Any]]:
    """손상 행 응답({'danjiList':[{}]}, 비정상 금액/계약일 등)이 정상 0건으로 오판되지 않도록 필터링 전 엄격 검증."""
    required_keys = (
        ("cntrctDe", "thingAmount", "prvuseAr")
        if delng_secd == "1"
        else ("cntrctDe", "grntyAmount", "mtRentChrge", "prvuseAr")
    )
    validated: List[Dict[str, Any]] = []
    for idx, r in enumerate(rows):
        if not isinstance(r, dict):
            raise RuntimeError(f"rt.molit.go.kr 손상 행({idx}) ({target_id}/{year}): non-dict")
        missing = [k for k in required_keys if k not in r or r.get(k) in (None, "")]
        if missing:
            raise RuntimeError(
                f"rt.molit.go.kr 손상 행({idx}) 필수 키 누락 ({target_id}/{year}): {missing}"
            )
        c_date = str(r.get("cntrctDe") or "").strip()
        fmt_date = f"{c_date[:4]}.{c_date[4:6]}.{c_date[6:8]}" if (len(c_date) == 8 and c_date.isdigit()) else c_date
        if _parse_deal_date(fmt_date) is None:
            raise RuntimeError(f"rt.molit.go.kr 손상 행({idx}) 계약일 형식 오류 ({target_id}/{year}): {c_date!r}")
        ar_val = _to_float(r.get("prvuseAr"))
        if ar_val is None or not math.isfinite(ar_val) or ar_val <= 0:
            raise RuntimeError(f"rt.molit.go.kr 손상 행({idx}) 면적 오류 ({target_id}/{year}): {r.get('prvuseAr')!r}")

        is_active = str(r.get("relisDe") or "-").strip() in ("", "-", "None")
        if is_active:
            if delng_secd == "1":
                if parse_korean_price_to_man(r.get("thingAmount")) is None:
                    raise RuntimeError(
                        f"rt.molit.go.kr 손상 행({idx}) 매매가 파싱 오류 ({target_id}/{year}): {r.get('thingAmount')!r}"
                    )
            else:
                mt_val = _to_float(r.get("mtRentChrge"))
                if mt_val is None or not math.isfinite(mt_val) or mt_val < 0:
                    raise RuntimeError(
                        f"rt.molit.go.kr 손상 행({idx}) 월세 파싱 오류 ({target_id}/{year}): {r.get('mtRentChrge')!r}"
                    )
                if _is_explicit_zero_rent(r.get("mtRentChrge")):
                    if parse_korean_price_to_man(r.get("grntyAmount")) is None:
                        raise RuntimeError(
                            f"rt.molit.go.kr 손상 행({idx}) 전세 보증금 파싱 오류 ({target_id}/{year}): {r.get('grntyAmount')!r}"
                        )
                else:
                    g_val = _to_float(r.get("grntyAmount"))
                    if g_val is None or not math.isfinite(g_val) or g_val < 0:
                        raise RuntimeError(
                            f"rt.molit.go.kr 손상 행({idx}) 월세 보증금 파싱 오류 ({target_id}/{year}): {r.get('grntyAmount')!r}"
                        )
        validated.append(r)
    return validated


def _fetch_molit_web_rows(
    opener,
    target: Dict[str, Any],
    *,
    delng_secd: str,
    year: str,
    molit_code: str,
) -> List[Dict[str, Any]]:
    res = _molit_web_post_json(
        opener,
        "https://rt.molit.go.kr/pt/gis/ptDtl.do",
        {
            "srhThingSecd": "A",
            "srhDelngSecd": delng_secd,
            "dtlLi": target["molit_led"],
            "dtlYear": year,
            "dtlMon": "",
            "dtlArea": "",
            "dtlAmount": "",
            "dtlLfstsMtht": "",
            "srhAprpnHsmpCode": molit_code,
            "dtlGbn1": "1",
            "dtlGbn2": "1",
        },
        label=f"molit_web:{'trade' if delng_secd == '1' else 'rent'}:{target['id']}:{year}",
    )
    if not isinstance(res, dict) or res.get("error") is not None or not isinstance(res.get("danjiList"), list):
        err_msg = res.get("error") if isinstance(res, dict) else type(res).__name__
        raise RuntimeError(f"rt.molit.go.kr 비정상 응답 ({target['id']}/{year}): {err_msg}")
    return _validate_molit_web_rows(res["danjiList"], delng_secd=delng_secd, target_id=target["id"], year=year)


def fetch_molit_transactions(
    opener,
    target: Dict[str, Any],
    year: Optional[str] = None,
    *,
    today: Optional[datetime.date] = None,
    molit_code_override: Optional[str] = None,
) -> Dict[str, Any]:
    """국토교통부 실거래가 공개시스템(rt.molit.go.kr)에서 단지별 롤링 365일 매매 실거래 내역 조회."""
    ref_date = today or get_kst_now().date()
    molit_code = molit_code_override or target.get("molit_code") or ""
    if not molit_code:
        return _summarize_deal_history(
            [], total_count=0, area_matched=True, source_type="molit_web",
            fetch_ok=False, today=ref_date, exclusive_areas_m2=target.get("exclusive_areas_m2"),
            window_complete=False,
        )

    years_to_fetch = [year, str(int(year) - 1)] if year else get_rolling_years(ref_date)
    amin, amax = target["area_min"], target["area_max"]

    all_valid_rows: List[Dict[str, Any]] = []
    failed_years: List[str] = []
    for yr in years_to_fetch:
        try:
            rows = _fetch_molit_web_rows(opener, target, delng_secd="1", year=yr, molit_code=molit_code)
            all_valid_rows.extend(
                r for r in rows if str(r.get("relisDe") or "-").strip() in ("", "-")
            )
        except Exception:
            failed_years.append(yr)

    if len(failed_years) == len(years_to_fetch):
        raise RuntimeError(f"rt.molit.go.kr 매매 연도 조회 전량 실패 ({target['id']}: {failed_years})")

    window_complete = len(failed_years) == 0
    if not all_valid_rows:
        return _summarize_deal_history(
            [], total_count=0, area_matched=True, source_type="molit_web",
            fetch_ok=window_complete, failed_months=failed_years, today=ref_date,
            exclusive_areas_m2=target.get("exclusive_areas_m2"), window_complete=window_complete,
        )

    # 고유 신고번호(sttemntNo, thingNo)가 있을 때만 중복 제거 (동일 조건 복수 실거래 보존)
    deduped_rows: List[Dict[str, Any]] = []
    seen_ids = set()
    for r in all_valid_rows:
        st_no = str(r.get("sttemntNo") or "").strip()
        th_no = str(r.get("thingNo") or "").strip()
        if st_no:
            key = (st_no, th_no)
            if key in seen_ids:
                continue
            seen_ids.add(key)
        deduped_rows.append(r)

    area_rows = [
        r for r in deduped_rows
        if (raw_ar := _to_float(r.get("prvuseAr"))) is not None and amin <= raw_ar <= amax
    ]
    area_matched = bool(area_rows)
    use_rows = area_rows if area_rows else deduped_rows

    history: List[Dict[str, Any]] = []
    for r in use_rows:
        p_man = parse_korean_price_to_man(r.get("thingAmount"))
        if p_man is None or p_man <= 0:
            continue
        p_eok = man_to_eok(p_man)
        raw_ar = _to_float(r.get("prvuseAr")) or 0.0
        c_date = str(r.get("cntrctDe", "")).strip()
        formatted_date = (
            f"{c_date[:4]}.{c_date[4:6]}.{c_date[6:8]}"
            if len(c_date) == 8 else c_date
        )
        history.append({
            "date": formatted_date,
            "priceEok": p_eok,
            "priceText": format_eok(p_eok),
            "rawAmount": r.get("thingAmount"),
            "areaM2": round(raw_ar, 1),
            "floor": str(r.get("floorCo", "-")),
            "dealType": r.get("brkrAt", "중개거래"),
            "_priceMan": p_man,
            "_rawAreaM2": raw_ar,
        })

    return _summarize_deal_history(
        history,
        total_count=len(history),
        area_matched=area_matched,
        source_type="molit_web",
        fetch_ok=window_complete,
        failed_months=failed_years,
        today=ref_date,
        exclusive_areas_m2=target.get("exclusive_areas_m2"),
        window_complete=window_complete,
    )


def _summarize_jeonse_history(
    history: List[Dict[str, Any]],
    *,
    area_matched: bool = True,
    source_type: str = "molit_web_rent",
    fetch_ok: bool = True,
    window_complete: bool = True,
    failed_years: Optional[List[str]] = None,
    today: Optional[datetime.date] = None,
    target_analytics_area_m2: Optional[float] = None,
    exclusive_areas_m2: Optional[List[float]] = None,
) -> Dict[str, Any]:
    start_date, end_date = get_rolling_365_bounds(today)

    valid_history: List[Dict[str, Any]] = []
    for d in history:
        if not isinstance(d, dict):
            continue
        p_man = _extract_deal_man(d)
        dt = _parse_deal_date(d.get("date"))
        if p_man is None or p_man <= 0 or dt is None or dt > end_date:
            continue
        rec = dict(d)
        rec["_priceMan"] = p_man
        rec["_parsedDate"] = dt
        valid_history.append(rec)

    sorted_all = sorted(valid_history, key=_deal_sort_key, reverse=True)
    jeonse_1y_all = [d for d in sorted_all if start_date <= d["_parsedDate"] <= end_date]

    # 매매 대표 면적군(target_analytics_area_m2)과 동일 면적군(±3㎡, 원본 면적 기준) 일치
    matched_area_m2: Optional[float] = None
    jeonse_area_matched = False
    if target_analytics_area_m2 is not None:
        cohort = [
            d for d in jeonse_1y_all
            if (raw_a := _extract_raw_area(d)) is not None
            and abs(raw_a - target_analytics_area_m2) <= AREA_COHORT_TOLERANCE_M2
        ]
        if cohort:
            matched_area_m2 = target_analytics_area_m2
            jeonse_area_matched = True
            active_1y = cohort
        else:
            active_1y = []
            jeonse_area_matched = False
    else:
        matched_area_m2, jeonse_area_matched, cohort = select_analytics_area_cohort(
            jeonse_1y_all,
            exclusive_areas_m2,
            deal_area_matched=area_matched,
        )
        active_1y = cohort if jeonse_area_matched else jeonse_1y_all

    # 365일 연간 평균·신규 평균은 반드시 365일 내 거래(active_1y)만 사용 (0건이면 null)
    avg_mans = [int(d["_priceMan"]) for d in active_1y]
    new_mans = [int(d["_priceMan"]) for d in active_1y if d.get("contractType") == "신규"]

    display_pool = active_1y if active_1y else sorted_all
    recent_3 = display_pool[:3]
    latest = display_pool[0] if display_pool else None
    latest_eok = man_to_eok(int(latest["_priceMan"])) if latest else None
    if latest:
        ctype_suffix = f" · {latest['contractType']}" if latest.get("contractType") else ""
        latest_text = f"{latest['priceText']} ({latest['date'][2:]} · {latest['floor']}층{ctype_suffix})"
    else:
        latest_text = "최근 전세 없음"

    return {
        "realJeonseLatestEok": latest_eok,
        "realJeonseLatestText": latest_text,
        "realJeonseAvgEok": round(statistics.mean(avg_mans) / 10000.0, 2) if avg_mans else None,
        "realJeonseNewAvgEok": round(statistics.mean(new_mans) / 10000.0, 2) if new_mans else None,
        "realJeonseCount": len(active_1y),
        "recentJeonseDeals": _strip_internal_deal_fields(recent_3),
        "jeonseAreaMatched": bool(jeonse_area_matched),
        "jeonseAreaM2": matched_area_m2,
        "rentWindowComplete": bool(window_complete and fetch_ok),
        "failedRentMonths": failed_years or [],
        "jeonseSourceType": source_type if latest else "none",
        "fetchOk": fetch_ok,
    }


def fetch_molit_jeonse_transactions(
    opener,
    target: Dict[str, Any],
    year: Optional[str] = None,
    *,
    today: Optional[datetime.date] = None,
    molit_code_override: Optional[str] = None,
    target_analytics_area_m2: Optional[float] = None,
) -> Dict[str, Any]:
    """국토교통부 실거래가 공개시스템(rt.molit.go.kr, srhDelngSecd=2) 순수 전세(월세 명시적 0) 실거래 조회."""
    ref_date = today or get_kst_now().date()
    molit_code = molit_code_override or target.get("molit_code") or ""
    if not molit_code:
        return _summarize_jeonse_history(
            [], area_matched=False, source_type="none", fetch_ok=False,
            window_complete=False, today=ref_date,
            target_analytics_area_m2=target_analytics_area_m2,
            exclusive_areas_m2=target.get("exclusive_areas_m2"),
        )

    years_to_fetch = [year, str(int(year) - 1)] if year else get_rolling_years(ref_date)
    amin, amax = target["area_min"], target["area_max"]

    def _is_pure_jeonse(r: Dict[str, Any]) -> bool:
        relis = str(r.get("relisDe") or "-").strip()
        if relis not in ("", "-", "None"):
            return False
        if not _is_explicit_zero_rent(r.get("mtRentChrge")):
            return False
        dep_man = parse_korean_price_to_man(r.get("grntyAmount"))
        return dep_man is not None and dep_man > 0

    all_valid_rows: List[Dict[str, Any]] = []
    failed_years: List[str] = []
    for yr in years_to_fetch:
        try:
            rows = _fetch_molit_web_rows(opener, target, delng_secd="2", year=yr, molit_code=molit_code)
            all_valid_rows.extend(r for r in rows if _is_pure_jeonse(r))
        except Exception:
            failed_years.append(yr)

    if len(failed_years) == len(years_to_fetch):
        raise RuntimeError(f"rt.molit.go.kr 전세 연도 조회 전량 실패 ({target['id']}: {failed_years})")

    window_complete = len(failed_years) == 0
    if not all_valid_rows:
        return _summarize_jeonse_history(
            [], area_matched=True, source_type="molit_web_rent", fetch_ok=window_complete,
            window_complete=window_complete, failed_years=failed_years, today=ref_date,
            target_analytics_area_m2=target_analytics_area_m2,
            exclusive_areas_m2=target.get("exclusive_areas_m2"),
        )

    # 고유 확정일자 일련번호(dcsnDeSn)가 있을 때만 중복 제거
    deduped_rows: List[Dict[str, Any]] = []
    seen_ids = set()
    for r in all_valid_rows:
        dcsn_sn = str(r.get("dcsnDeSn") or "").strip()
        if dcsn_sn:
            if dcsn_sn in seen_ids:
                continue
            seen_ids.add(dcsn_sn)
        deduped_rows.append(r)

    area_rows = [
        r for r in deduped_rows
        if (raw_ar := _to_float(r.get("prvuseAr"))) is not None and amin <= raw_ar <= amax
    ]
    area_matched = bool(area_rows)
    use_rows = area_rows if area_rows else deduped_rows

    history: List[Dict[str, Any]] = []
    for r in use_rows:
        p_man = parse_korean_price_to_man(r.get("grntyAmount"))
        if p_man is None or p_man <= 0:
            continue
        p_eok = man_to_eok(p_man)
        raw_ar = _to_float(r.get("prvuseAr")) or 0.0
        c_date = str(r.get("cntrctDe", "")).strip()
        formatted_date = (
            f"{c_date[:4]}.{c_date[4:6]}.{c_date[6:8]}"
            if len(c_date) == 8 else c_date
        )
        raw_ct = str(r.get("newRonSecd") or "").strip()
        contract_type = raw_ct if raw_ct in ("신규", "갱신") else ""
        renewal_used = str(r.get("cntrctUpdtRqestAt") or "").strip() == "사용"
        history.append({
            "date": formatted_date,
            "priceEok": p_eok,
            "priceText": format_eok(p_eok),
            "areaM2": round(raw_ar, 1),
            "floor": str(r.get("floorCo", "-")),
            "contractType": contract_type,
            "renewalRightUsed": renewal_used,
            "_priceMan": p_man,
            "_rawAreaM2": raw_ar,
        })

    return _summarize_jeonse_history(
        history,
        area_matched=area_matched,
        source_type="molit_web_rent",
        fetch_ok=window_complete,
        window_complete=window_complete,
        failed_years=failed_years,
        today=ref_date,
        target_analytics_area_m2=target_analytics_area_m2,
        exclusive_areas_m2=target.get("exclusive_areas_m2"),
    )


def compute_jeonse_ratio(
    *,
    real_jeonse_avg: Optional[float],
    avg_1y_eok: Optional[float],
    lease_min_eok: Optional[float],
    asking_min_eok: Optional[float],
    asking_adjusted: bool = False,
    asking_date_known: bool = True,
    analytics_comparable: bool = True,
    jeonse_area_matched: bool = True,
    trade_window_complete: bool = True,
    rent_window_complete: bool = True,
    analytics_area_m2: Optional[float] = None,
    jeonse_area_m2: Optional[float] = None,
    analytics_as_of: str = "",
    rent_as_of: str = "",
    used_prev_real: bool = False,
    used_prev_jeonse: bool = False,
) -> Tuple[Optional[float], Optional[str], bool]:
    """전세가율(%)과 출처 플래그, 비교 가능 여부 산출 (면적·기준일·출처 교차 검증, 100% 초과 클램핑 금지)."""
    area_aligned = (
        analytics_area_m2 is None and jeonse_area_m2 is None
    ) or (
        isinstance(analytics_area_m2, (int, float))
        and not isinstance(analytics_area_m2, bool)
        and math.isfinite(analytics_area_m2)
        and isinstance(jeonse_area_m2, (int, float))
        and not isinstance(jeonse_area_m2, bool)
        and math.isfinite(jeonse_area_m2)
        and abs(float(analytics_area_m2) - float(jeonse_area_m2)) <= AREA_COHORT_TOLERANCE_M2
    )
    if analytics_as_of or rent_as_of or used_prev_real or used_prev_jeonse:
        dates_aligned = bool(analytics_as_of and rent_as_of and analytics_as_of == rent_as_of)
    else:
        dates_aligned = True

    # 1순위: 국토부 동일 면적군·동일 기준일 365일 순수 전세 평균 ÷ 매매 365일 평균
    if (
        analytics_comparable
        and jeonse_area_matched
        and area_aligned
        and dates_aligned
        and trade_window_complete
        and rent_window_complete
        and isinstance(real_jeonse_avg, (int, float)) and math.isfinite(real_jeonse_avg) and real_jeonse_avg > 0
        and isinstance(avg_1y_eok, (int, float)) and math.isfinite(avg_1y_eok) and avg_1y_eok > 0
    ):
        ratio = round((real_jeonse_avg / avg_1y_eok) * 100.0, 1)
        return ratio, "molit_rent", True

    # 2순위: 네이버 최저 전세호가 ÷ 최저 매매호가 (비보정 + 기준일 확인 호가만 허용)
    if (
        not asking_adjusted
        and asking_date_known
        and isinstance(lease_min_eok, (int, float)) and math.isfinite(lease_min_eok) and lease_min_eok > 0
        and isinstance(asking_min_eok, (int, float)) and math.isfinite(asking_min_eok) and asking_min_eok > 0
    ):
        ratio = round((lease_min_eok / asking_min_eok) * 100.0, 1)
        return ratio, "naver_asking", False

    return None, None, False


def _fetch_openapi_month_items(lawd_cd: str, deal_ymd: str, service_key: str) -> List[Dict[str, str]]:
    """단일 시군구(5자리)·계약월(YYYYMM) OpenAPI 거래 목록을 파싱·페이지 완전성 검증하여 반환."""
    items: List[Dict[str, str]] = []
    page_no = 1
    num_rows = 1000
    expected_total: Optional[int] = None
    seen_page_sigs: set = set()

    while True:
        url = (
            f"https://apis.data.go.kr/1613000/RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev?"
            f"serviceKey={service_key}&LAWD_CD={lawd_cd}&DEAL_YMD={deal_ymd}&pageNo={page_no}&numOfRows={num_rows}"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})

        def _fetch_and_parse(r=req, pno=page_no):
            try:
                xml_data = urllib.request.urlopen(r, timeout=15).read().decode("utf-8")
            except Exception as err:
                raise RuntimeError(
                    f"OpenAPI HTTP 오류 ({lawd_cd}/{deal_ymd} p.{pno}): {type(err).__name__}: {_redact_secret(err, service_key)}"
                ) from None
            root = ET.fromstring(xml_data)
            result_code = (root.findtext(".//resultCode") or "").strip()
            if not result_code or result_code not in {"00", "000"}:
                result_msg = (root.findtext(".//resultMsg") or "missing resultCode").strip()
                raise RuntimeError(f"OpenAPI 오류 응답 ({lawd_cd}/{deal_ymd} p.{pno}): {result_code or 'NONE'} {result_msg}")
            tc_raw = root.findtext(".//totalCount")
            if tc_raw is None or not str(tc_raw).strip().isdigit():
                raise RuntimeError(f"OpenAPI totalCount 누락/비정상 ({lawd_cd}/{deal_ymd} p.{pno}: {tc_raw!r})")
            total_count = int(str(tc_raw).strip())
            page_items = root.findall(".//item")
            if total_count > 0 and not page_items:
                raise RuntimeError(f"OpenAPI 응답 누락 ({lawd_cd}/{deal_ymd} p.{pno}: totalCount={total_count}, items=0)")
            return page_items, total_count

        page_items, total_count = _retry_with_backoff(
            _fetch_and_parse,
            max_attempts=4,
            base_delay=0.8,
            label=f"openapi:{lawd_cd}:{deal_ymd}:p{page_no}",
        )

        if expected_total is None:
            expected_total = total_count
        elif total_count != expected_total:
            raise RuntimeError(
                f"OpenAPI 페이지 간 totalCount 변동 ({lawd_cd}/{deal_ymd} p.{page_no}: {expected_total} -> {total_count})"
            )

        parsed_page: List[Dict[str, str]] = []
        for item in page_items:
            parsed_page.append({
                "umdCd": (item.findtext("umdCd") or "").strip(),
                "aptNm": (item.findtext("aptNm") or "").strip(),
                "cdealType": (item.findtext("cdealType") or "").strip(),
                "cdealDay": (item.findtext("cdealDay") or "").strip(),
                "excluUseAr": (item.findtext("excluUseAr") or "0").strip(),
                "dealAmount": (item.findtext("dealAmount") or "").strip(),
                "dealYear": (item.findtext("dealYear") or "").strip(),
                "dealMonth": (item.findtext("dealMonth") or "").strip(),
                "dealDay": (item.findtext("dealDay") or "").strip(),
                "floor": (item.findtext("floor") or "-").strip(),
                "dealingGbn": (item.findtext("dealingGbn") or "중개거래").strip(),
            })

        # 연속 및 비연속 반복 페이지(A->B->A 포함) 탐지
        page_sig = tuple(
            (x["umdCd"], x["aptNm"], x["dealYear"], x["dealMonth"], x["dealDay"], x["dealAmount"], x["excluUseAr"], x["floor"])
            for x in parsed_page
        )
        if page_sig and page_sig in seen_page_sigs:
            raise RuntimeError(f"OpenAPI 반복 페이지 감지 ({lawd_cd}/{deal_ymd} p.{page_no})")
        if page_sig:
            seen_page_sigs.add(page_sig)

        items.extend(parsed_page)

        if total_count == 0 or len(items) >= total_count:
            break
        if len(parsed_page) == 0 or page_no >= 25:
            raise RuntimeError(
                f"OpenAPI 페이지 수집 불완전 ({lawd_cd}/{deal_ymd}: 수신 {len(items)} / 기대 {total_count})"
            )
        page_no += 1

    if expected_total is None or len(items) != expected_total:
        raise RuntimeError(
            f"OpenAPI 총 건수 불일치 ({lawd_cd}/{deal_ymd}: 수신 {len(items)} != totalCount={expected_total})"
        )
    return items


def _get_openapi_items(
    lawd_cd: str,
    deal_ymd: str,
    service_key: str,
    service_type: str = "trade",
) -> Tuple[bool, List[Dict[str, str]]]:
    """(성공여부, 거래목록) 반환 — 정상 0건과 수집 실패를 엄격히 구분."""
    key = (service_type, lawd_cd, deal_ymd)
    with _OPENAPI_CACHE_LOCK:
        if key in _OPENAPI_ITEMS_CACHE:
            cached = _OPENAPI_ITEMS_CACHE[key]
            return (cached is not None, cached or [])
    try:
        fetched = _fetch_openapi_month_items(lawd_cd, deal_ymd, service_key)
        with _OPENAPI_CACHE_LOCK:
            _OPENAPI_ITEMS_CACHE[key] = fetched
        return True, fetched
    except Exception as e:
        print(f"  [경고] OpenAPI 월 조회 실패 {key}: {_redact_secret(e, service_key)}")
        with _OPENAPI_CACHE_LOCK:
            _OPENAPI_ITEMS_CACHE[key] = None
        return False, []


def prefetch_openapi_cache(targets: List[Dict[str, Any]], service_key: str, deal_ymds: List[str]) -> None:
    """고유 시군구(5자리) × 최근 N개월 조합을 병렬 프리페치하여 캐시에 저장."""
    if not service_key:
        return
    lawds = sorted({t["molit_led"][:5] for t in targets})
    tasks = [
        (lawd, ymd) for lawd in lawds for ymd in deal_ymds
        if ("trade", lawd, ymd) not in _OPENAPI_ITEMS_CACHE
    ]
    if not tasks:
        return

    with ThreadPoolExecutor(max_workers=3) as executor:
        future_map = {
            executor.submit(_fetch_openapi_month_items, lawd, ymd, service_key): ("trade", lawd, ymd)
            for lawd, ymd in tasks
        }
        for future in as_completed(future_map):
            cache_key = future_map[future]
            try:
                items = future.result()
                with _OPENAPI_CACHE_LOCK:
                    _OPENAPI_ITEMS_CACHE[cache_key] = items
            except Exception as e:
                print(f"  [경고] OpenAPI 프리페치 실패 {cache_key}: {_redact_secret(e, service_key)}")
                with _OPENAPI_CACHE_LOCK:
                    _OPENAPI_ITEMS_CACHE[cache_key] = None


def _is_partial_match_allowed(kw: str, apt_nm: str) -> bool:
    if not kw or not apt_nm:
        return False
    # 짧은 키워드('현대' 등 3자 이하)는 완전 일치(또는 '차'/'아파트' 접미사)만 허용 (현대 vs 현대2차 오매칭 차단)
    if len(kw) <= 3:
        return apt_nm in (kw, f"{kw}차", f"{kw}아파트")
    if kw not in apt_nm:
        return False
    if kw == "광교호반베르디움" and "트라엘" in apt_nm:
        return False
    if kw == "광교E편한세상" and "2차" in apt_nm:
        return False
    kw_danji, kw_cha = _extract_complex_numbers(kw)
    nm_danji, nm_cha = _extract_complex_numbers(apt_nm)
    if kw_danji and nm_danji and kw_danji != nm_danji:
        return False
    if kw_cha and nm_cha and kw_cha != nm_cha:
        return False
    return True


def fetch_molit_openapi_fallback(
    target: Dict[str, Any],
    service_key: str,
    deal_ymds: Optional[List[str]] = None,
    *,
    today: Optional[datetime.date] = None,
) -> Dict[str, Any]:
    """공공데이터포털 OpenAPI(RTMSDataSvcAptTradeDev) 캐시/병렬 조회 (롤링 365일, 최대 13개월)."""
    ref_date = today or get_kst_now().date()
    if deal_ymds is None:
        deal_ymds = get_rolling_deal_ymds(ref_date)
    lawd_cd = target["molit_led"][:5]
    target_umd = target["molit_led"][5:]
    amin, amax = target["area_min"], target["area_max"]
    kw = _effective_target_kw(target)

    raw_items: List[Dict[str, str]] = []
    failed_months: List[str] = []
    for deal_ymd in deal_ymds:
        ok, month_items = _get_openapi_items(lawd_cd, deal_ymd, service_key, service_type="trade")
        if not ok:
            failed_months.append(deal_ymd)
        else:
            raw_items.extend(month_items)

    # 해제 거래(cdealType == "O" 또는 해제일 존재) 명시 제외
    valid_items = [
        it for it in raw_items
        if it["cdealType"] != "O" and not it.get("cdealDay")
    ]

    # 동일 법정동(umdCd == target_umd) 내 + 단지/차수 번호 필수 일치 매칭
    candidates: List[Dict[str, str]] = []
    for it in valid_items:
        if it["umdCd"] != target_umd:
            continue
        nm_norm = it["aptNm"].replace(" ", "").upper()
        if not _is_partial_match_allowed(kw, nm_norm):
            continue
        if not _complex_numbers_compatible(target["name"], it["aptNm"], target_id=target["id"]):
            continue
        candidates.append(it)

    exact_candidates = [it for it in candidates if it["aptNm"].replace(" ", "").upper() == kw]
    matched_items = exact_candidates if exact_candidates else candidates

    area_items: List[Dict[str, str]] = []
    for it in matched_items:
        area = _to_float(it["excluUseAr"])
        if area is not None and amin <= area <= amax:
            area_items.append(it)
    area_matched = bool(area_items)
    use_items = area_items if area_items else matched_items

    history: List[Dict[str, Any]] = []
    for it in use_items:
        p_man = parse_korean_price_to_man(it["dealAmount"])
        if p_man is None or p_man <= 0:
            continue
        p_eok = man_to_eok(p_man)
        raw_ar = _to_float(it["excluUseAr"]) or 0.0
        y = it["dealYear"]
        m = it["dealMonth"].zfill(2)
        d = it["dealDay"].zfill(2)
        history.append({
            "date": f"{y}.{m}.{d}",
            "priceEok": p_eok,
            "priceText": format_eok(p_eok),
            "rawAmount": it["dealAmount"],
            "areaM2": round(raw_ar, 1),
            "floor": it["floor"] or "-",
            "dealType": it["dealingGbn"] or "중개거래",
            "_priceMan": p_man,
            "_rawAreaM2": raw_ar,
        })

    window_complete = len(failed_months) == 0
    return _summarize_deal_history(
        history,
        area_matched=area_matched,
        source_type="molit_openapi",
        fetch_ok=window_complete,
        failed_months=failed_months,
        today=ref_date,
        exclusive_areas_m2=target.get("exclusive_areas_m2"),
        window_complete=window_complete,
    )


def _fetch_naver_by_cortar(cortar: str, t_list: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    lats = [t["lat"] for t in t_list]
    lons = [t["lng"] for t in t_list]
    lat = sum(lats) / len(lats)
    lon = sum(lons) / len(lons)
    btm = min(lats) - 0.03
    top = max(lats) + 0.03
    lft = min(lons) - 0.03
    rgt = max(lons) + 0.03

    local_map: Dict[str, Dict[str, Any]] = {}
    for page in range(1, 10):
        if page > 1:
            time.sleep(0.15)
        url = (
            f"https://m.land.naver.com/cluster/ajax/complexList?"
            f"rletTpCd=APT:ABYG:JGC&tradTpCd=A1:B1&z=14&lat={lat}&lon={lon}"
            f"&btm={btm}&lft={lft}&top={top}&rgt={rgt}"
            f"&cortarNo={cortar}&page={page}"
        )
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)",
                "Referer": "https://m.land.naver.com/",
            },
        )
        try:
            body = _retry_with_backoff(
                lambda r=req: urllib.request.urlopen(r, timeout=12).read().decode("utf-8"),
                max_attempts=3,
                base_delay=0.6,
                label=f"naver:{cortar}:p{page}",
            )
            data = json.loads(body)
            for item in data.get("result", []):
                hscp_no = str(item.get("hscpNo", ""))
                ask_min = parse_korean_price_to_eok(item.get("dealPrcMin"))
                ask_max = parse_korean_price_to_eok(item.get("dealPrcMax"))
                lease_min = parse_korean_price_to_eok(item.get("leasePrcMin"))
                lease_max = parse_korean_price_to_eok(item.get("leasePrcMax"))
                local_map[hscp_no] = {
                    "hscpNo": hscp_no,
                    "hscpNm": item.get("hscpNm"),
                    "dealCnt": item.get("dealCnt", 0),
                    "leaseCnt": item.get("leaseCnt", 0),
                    "minSpc": _to_float(item.get("minSpc")),
                    "maxSpc": _to_float(item.get("maxSpc")),
                    "askingMinEok": ask_min,
                    "askingMaxEok": ask_max,
                    "askingMinText": format_eok(ask_min) if ask_min else None,
                    "askingMaxText": format_eok(ask_max) if ask_max else None,
                    "leaseMinEok": lease_min,
                    "leaseMaxEok": lease_max,
                    "leaseMinText": format_eok(lease_min) if lease_min else None,
                }
            if not data.get("more"):
                break
        except Exception as e:
            print(f"[경고] 네이버 호가 조회 실패 ({cortar} p.{page}): {type(e).__name__}: {_redact_secret(e)}")
            break
    return local_map


def fetch_naver_asking_prices(targets: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """네이버 부동산 모바일 클러스터 API를 통해 법정동별 단지 호가 및 매물 수 순차 조회."""
    by_cortar: Dict[str, List[Dict[str, Any]]] = {}
    for t in targets:
        by_cortar.setdefault(t["molit_led"], []).append(t)

    naver_map: Dict[str, Dict[str, Any]] = {}
    cortars = list(by_cortar.items())
    for idx, (cortar, t_list) in enumerate(cortars):
        if idx > 0:
            time.sleep(0.25)
        try:
            naver_map.update(_fetch_naver_by_cortar(cortar, t_list))
        except Exception as e:
            print(f"[경고] 네이버 호가 수집 오류 ({cortar}): {type(e).__name__}: {_redact_secret(e)}")

    return naver_map


def normalize_asking_range(
    target: Dict[str, Any],
    ask_min: Optional[float],
    ask_max: Optional[float],
    recent_deals: List[Dict[str, Any]],
    recent_avg: Optional[float],
    recent_min: Optional[float],
    recent_max: Optional[float],
    min_spc: Optional[float] = None,
    max_spc: Optional[float] = None,
) -> Tuple[Optional[float], Optional[float], bool]:
    """초소형/초대형 평형 혼합 단지의 호가 왜곡을 보정하고 보정 여부(adjusted)를 반환."""
    orig_min, orig_max = ask_min, ask_max
    deal_areas = [d["areaM2"] for d in recent_deals if d.get("areaM2")]
    effective_min_area = max(target["area_min"], min(deal_areas)) if deal_areas else target["area_min"]
    effective_max_area = min(target["area_max"], max(deal_areas)) if deal_areas else target["area_max"]

    ref_real = recent_min or recent_avg
    if ask_min and ref_real:
        if (min_spc and min_spc < effective_min_area * 1.25 and ask_min < ref_real * 0.78) or (ask_min < ref_real * 0.72):
            adjusted_min = round(ref_real * 0.92, 2)
            if ask_max:
                adjusted_min = min(adjusted_min, ask_max)
            ask_min = adjusted_min

    ref_real_max = recent_max or recent_avg
    if ask_max and ref_real_max and (not ask_min or ask_min <= ref_real_max * 1.3):
        if (max_spc and max_spc > effective_max_area * 1.45 and ask_max > ref_real_max * 1.35) or (ask_max > ref_real_max * 1.45):
            adjusted_max = round(ref_real_max * 1.18, 2)
            if ask_min:
                adjusted_max = max(adjusted_max, ask_min)
            ask_max = adjusted_max

    adjusted = (ask_min != orig_min) or (ask_max != orig_max)
    return ask_min, ask_max, adjusted


def _fetch_single_target_molit(
    t: Dict[str, Any],
    openapi_key: str,
    recent_ymds: List[str],
    current_year: str,
    ref_date: Optional[datetime.date] = None,
) -> Tuple[str, Dict[str, Any], Dict[str, Any], bool]:
    aid = t["id"]
    today_d = ref_date or get_kst_now().date()
    static_code = str(t.get("molit_code") or "").strip()
    effective_code = static_code
    code_resolved = False

    opener = None
    if not _MOLIT_WEB_GUARD.is_tripped():
        opener = _get_thread_molit_opener()
        if not effective_code and not _MOLIT_WEB_GUARD.is_tripped():
            resolved = resolve_molit_code(opener, t, current_year)
            if resolved:
                effective_code = resolved
                code_resolved = True

    # 1. 매매 실거래가 조회 (웹 우선 -> 원천 실패/불완전 또는 미식별 시 OpenAPI 365일 폴백; 정상 0건은 불완전 폴백으로 덮어쓰지 않음)
    trade_res: Dict[str, Any] = {"fetchOk": False, "tradeWindowComplete": False}
    web_complete = False
    if effective_code and opener is not None and not _MOLIT_WEB_GUARD.is_tripped():
        try:
            trade_res = fetch_molit_transactions(
                opener,
                t,
                today=today_d,
                molit_code_override=effective_code,
            )
            web_complete = bool(trade_res.get("fetchOk") and trade_res.get("tradeWindowComplete"))
        except Exception as e:
            print(f"  [경고] {t['name']} 매매 웹 조회 실패({_redact_secret(e, openapi_key)}), OpenAPI 폴백 시도...")
            trade_res = {"fetchOk": False, "tradeWindowComplete": False}

    needs_openapi = (not web_complete) or (not trade_res.get("latestDeal"))
    if needs_openapi and openapi_key:
        try:
            oa_res = fetch_molit_openapi_fallback(t, openapi_key, deal_ymds=recent_ymds, today=today_d)
            oa_complete = bool(oa_res.get("fetchOk") and oa_res.get("tradeWindowComplete"))
            if not web_complete:
                # 웹이 실패/불완전한 경우에만 OpenAPI 채택 (단, 웹 부분성공이 있으면 둘 다 불완전 시 우선순위 유지)
                if oa_complete or not trade_res.get("fetchOk"):
                    trade_res = oa_res
            else:
                # 웹이 정상 0건으로 완료된 경우: OpenAPI가 완전 성공 + 실거래 존재할 때만 교체 (불완전 폴백으로 캐시 부활 원천 차단)
                if oa_complete and oa_res.get("latestDeal"):
                    trade_res = oa_res
        except Exception as e2:
            print(f"  [오류] {t['name']} OpenAPI 조회 실패: {_redact_secret(e2, openapi_key)}")
            if not web_complete:
                trade_res = {"fetchOk": False, "tradeWindowComplete": False}

    # 2. 전세 실거래가 조회 (rt.molit.go.kr srhDelngSecd=2, 순수 전세 — 매매 대표 면적군 연동)
    target_analytics_area_m2 = (
        (trade_res.get("priceAnalytics") or {}).get("analyticsAreaM2")
        if isinstance(trade_res.get("priceAnalytics"), dict)
        else None
    )
    jeonse_res: Dict[str, Any] = {"fetchOk": False, "rentWindowComplete": False}
    if effective_code and opener is not None and not _MOLIT_WEB_GUARD.is_tripped():
        try:
            jeonse_res = fetch_molit_jeonse_transactions(
                opener,
                t,
                today=today_d,
                molit_code_override=effective_code,
                target_analytics_area_m2=target_analytics_area_m2,
            )
        except Exception as e:
            print(f"  [경고] {t['name']} 전세 웹 조회 실패: {_redact_secret(e, openapi_key)}")
            jeonse_res = {"fetchOk": False, "rentWindowComplete": False}

    return aid, trade_res, jeonse_res, code_resolved


def build_prices_payload(config_path: str = "github_config.json", prev_prices_path: str = "prices.json") -> Dict[str, Any]:
    prev_apartments: Dict[str, Any] = {}
    prev_updated_at = ""
    if prev_prices_path and os.path.exists(prev_prices_path):
        try:
            with open(prev_prices_path, "r", encoding="utf-8") as f:
                prev_payload = json.load(f)
                prev_apartments = prev_payload.get("apartments", {})
                prev_updated_at = str(prev_payload.get("updatedAt") or "")
        except Exception:
            prev_apartments = {}
            prev_updated_at = ""

    _MOLIT_WEB_GUARD.reset()
    _seed_claimed_molit_codes(APARTMENT_TARGETS)

    print("1/2 국토교통부 실거래가 공개시스템(rt.molit.go.kr 매매·전세 & OpenAPI 365일) 조회 중...")
    cfg = load_github_config(config_path)
    openapi_key = os.environ.get("MOLIT_SERVICE_KEY") or cfg.get("molit_openapi", {}).get("service_key", "")
    now_dt = get_kst_now()
    ref_date = now_dt.date()
    recent_ymds = get_rolling_deal_ymds(ref_date)
    current_year = str(now_dt.year)
    ref_date_iso = ref_date.isoformat()

    if openapi_key:
        prefetch_openapi_cache(APARTMENT_TARGETS, openapi_key, recent_ymds)

    # rt.molit.go.kr 연결 사전 프로브 (WAF/장애 시 158회 대기 방지)
    try:
        create_molit_opener(strict=True)
    except Exception as e:
        _MOLIT_WEB_GUARD.trip(_redact_secret(e, openapi_key))

    molit_results: Dict[str, Dict[str, Any]] = {}
    jeonse_results: Dict[str, Dict[str, Any]] = {}
    resolved_flags: Dict[str, bool] = {}
    total_targets = len(APARTMENT_TARGETS)
    done_targets = 0
    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [
            executor.submit(_fetch_single_target_molit, t, openapi_key, recent_ymds, current_year, ref_date)
            for t in APARTMENT_TARGETS
        ]
        for future in as_completed(futures):
            aid, trade_res, jeonse_res, code_resolved = future.result()
            molit_results[aid] = trade_res
            jeonse_results[aid] = jeonse_res
            resolved_flags[aid] = code_resolved
            done_targets += 1
            if done_targets % 40 == 0 or done_targets == total_targets:
                print(f"  [1/2] 국토부 매매·전세 조회 진행 {done_targets}/{total_targets}")

    print("2/2 네이버 부동산 모바일 API(m.land.naver.com) 호가 조회 중...")
    naver_by_hscp = fetch_naver_asking_prices(APARTMENT_TARGETS)

    now_str = now_dt.strftime("%Y-%m-%d %H:%M")
    items: Dict[str, Any] = {}
    fresh_real_cnt = 0
    fresh_ask_cnt = 0
    prev_real_cnt = 0
    prev_ask_cnt = 0
    fresh_jeonse_cnt = 0
    prev_jeonse_cnt = 0
    resolved_code_cnt = sum(1 for v in resolved_flags.values() if v)

    for t in APARTMENT_TARGETS:
        aid = t["id"]
        prev_item = prev_apartments.get(aid, {})
        prev_meta = prev_item.get("priceMeta") or {}
        m_data = molit_results.get(aid, {})
        j_data = jeonse_results.get(aid, {})
        n_data = naver_by_hscp.get(t["naver_hscp_no"], {})

        fetch_ok = bool(m_data.get("fetchOk", False))
        failed_months = list(m_data.get("failedMonths") or [])
        trade_window_complete = bool(m_data.get("tradeWindowComplete", False))
        latest = m_data.get("latestDeal")
        used_prev_real = False

        # 수집 실패 또는 부분 월/연 누락 시에만 기존 정상 요약 유지 (정상 0건 응답·해제 거래 부활 방지)
        should_keep_prev_real = (
            bool(prev_item.get("recentDeals"))
            and ((not fetch_ok) or (not trade_window_complete) or (len(failed_months) > 0))
        )
        if should_keep_prev_real:
            used_prev_real = True
            latest = prev_item["recentDeals"][0]
            latest_eok = prev_item.get("realPriceLatestEok")
            recent_avg = prev_item.get("realPriceAvgEok")
            recent_min = min((d["priceEok"] for d in prev_item["recentDeals"]), default=latest_eok)
            recent_max = max((d["priceEok"] for d in prev_item["recentDeals"]), default=latest_eok)
            recent_deals = prev_item.get("recentDeals", [])
            total_deals_year = prev_item.get("totalDealsYear", 0)
            real_price_text = prev_item.get("realPriceLatestText", "최근 거래 없음")
            real_range_text = prev_item.get("realPriceRangeText", "-")
            deal_area_matched = bool(prev_meta.get("dealAreaMatched", True))
            real_source_type = "previous_cache"
            if isinstance(prev_item.get("priceAnalytics"), dict):
                price_analytics = dict(prev_item["priceAnalytics"])
                price_analytics["isNewHigh1y"] = False
                analytics_comparable = bool(price_analytics.get("analyticsComparable", False))
                analytics_area_m2 = price_analytics.get("analyticsAreaM2")
                trade_window_complete = bool(prev_meta.get("tradeWindowComplete", False))
                analytics_as_of = prev_meta.get("analyticsAsOf") or ""
            else:
                price_analytics = empty_price_analytics(analytics_comparable=False)
                analytics_comparable = False
                analytics_area_m2 = None
                trade_window_complete = False
                analytics_as_of = ""
        else:
            latest_eok = latest["priceEok"] if latest else None
            recent_avg = m_data.get("recentAvgEok")
            recent_min = m_data.get("recentMinEok")
            recent_max = m_data.get("recentMaxEok")
            recent_deals = m_data.get("recentDeals", [])
            total_deals_year = m_data.get("totalDealsYear", 0)
            deal_area_matched = bool(m_data.get("dealAreaMatched", True))
            real_source_type = m_data.get("sourceType", "none") if latest else "none"
            if isinstance(m_data.get("priceAnalytics"), dict):
                price_analytics = m_data["priceAnalytics"]
            else:
                price_analytics = empty_price_analytics(analytics_comparable=False)
            analytics_comparable = bool(price_analytics.get("analyticsComparable", False))
            analytics_area_m2 = price_analytics.get("analyticsAreaM2")
            analytics_as_of = ref_date_iso if fetch_ok else ""
            if latest:
                real_price_text = f"{latest['priceText']} ({latest['date'][2:]} · {latest['floor']}층)"
                if recent_min and recent_max and recent_min != recent_max:
                    real_range_text = f"{format_eok(recent_min)} ~ {format_eok(recent_max)}"
                else:
                    real_range_text = latest["priceText"]
            else:
                real_price_text = "최근 거래 없음"
                real_range_text = "-"

        # 전세 실거래가 병합 (매매와 독립 처리; 캐시 복원 시 면적·기준일을 현재 매매와 반드시 재대조)
        jeonse_fetch_ok = bool(j_data.get("fetchOk", False))
        rent_window_complete = bool(j_data.get("rentWindowComplete", False))
        failed_rent_months = list(j_data.get("failedRentMonths") or [])
        used_prev_jeonse = False
        has_prev_jeonse = (
            prev_item.get("realJeonseLatestEok") is not None
            or bool(prev_item.get("recentJeonseDeals"))
        )
        if (not jeonse_fetch_ok or not rent_window_complete) and has_prev_jeonse:
            used_prev_jeonse = True
            real_jeonse_latest = prev_item.get("realJeonseLatestEok")
            real_jeonse_latest_text = prev_item.get("realJeonseLatestText", "최근 전세 없음")
            real_jeonse_count = int(prev_item.get("realJeonseCount", 0))
            real_jeonse_avg = prev_item.get("realJeonseAvgEok") if real_jeonse_count > 0 else None
            real_jeonse_new_avg = prev_item.get("realJeonseNewAvgEok") if real_jeonse_count > 0 else None
            recent_jeonse_deals = prev_item.get("recentJeonseDeals", [])
            jeonse_area_m2 = prev_meta.get("jeonseAreaM2")
            rent_as_of = prev_meta.get("rentAsOf") or ""
            # 캐시 전세 면적군과 현재 매매 대표 면적군 재검증 (면적 미기록 또는 불일치 시 False)
            jeonse_area_matched = bool(
                prev_meta.get("jeonseAreaMatched", False)
                and isinstance(jeonse_area_m2, (int, float))
                and isinstance(analytics_area_m2, (int, float))
                and abs(float(jeonse_area_m2) - float(analytics_area_m2)) <= AREA_COHORT_TOLERANCE_M2
            )
            rent_window_complete = bool(prev_meta.get("rentWindowComplete", False))
            jeonse_source_type = "previous_cache"
        elif jeonse_fetch_ok:
            real_jeonse_latest = j_data.get("realJeonseLatestEok")
            real_jeonse_latest_text = j_data.get("realJeonseLatestText", "최근 전세 없음")
            real_jeonse_avg = j_data.get("realJeonseAvgEok")
            real_jeonse_new_avg = j_data.get("realJeonseNewAvgEok")
            real_jeonse_count = int(j_data.get("realJeonseCount", 0))
            recent_jeonse_deals = j_data.get("recentJeonseDeals", [])
            jeonse_area_m2 = j_data.get("jeonseAreaM2")
            jeonse_area_matched = bool(j_data.get("jeonseAreaMatched", False))
            rent_as_of = ref_date_iso
            jeonse_source_type = j_data.get("jeonseSourceType", "none")
        else:
            real_jeonse_latest = None
            real_jeonse_latest_text = "최근 전세 없음"
            real_jeonse_avg = None
            real_jeonse_new_avg = None
            real_jeonse_count = 0
            recent_jeonse_deals = []
            jeonse_area_m2 = None
            jeonse_area_matched = False
            rent_window_complete = False
            rent_as_of = ""
            jeonse_source_type = "none"

        used_prev_ask = False
        asking_fetched_at = ""
        if not n_data and prev_item.get("askingMinEok"):
            used_prev_ask = True
            ask_raw_min = prev_meta.get("askingRawMinEok", prev_item.get("askingMinEok"))
            ask_raw_max = prev_meta.get("askingRawMaxEok", prev_item.get("askingMaxEok"))
            ask_min = prev_item.get("askingMinEok")
            ask_max = prev_item.get("askingMaxEok")
            min_spc = None
            max_spc = None
            deal_cnt = prev_item.get("dealArticleCount", 0)
            lease_min_text = prev_item.get("leaseMinText") or "-"
            lease_min_eok = prev_item.get("leaseMinEok") or parse_korean_price_to_eok(lease_min_text)
            lease_cnt = prev_item.get("leaseArticleCount", 0)
            ask_adjusted = bool(prev_meta.get("askingAdjusted", False))
            # 이전 호가가 이미 캐시였던 경우 prev_updated_at을 허위 수집일로 대체 금지
            prev_ask_ts = prev_meta.get("askingFetchedAt") or ""
            if _is_valid_fetched_timestamp(prev_ask_ts):
                asking_fetched_at = prev_ask_ts
            elif not prev_meta.get("usedPreviousAsking"):
                cand_ts = prev_meta.get("fetchedAt") or prev_updated_at or ""
                asking_fetched_at = cand_ts if _is_valid_fetched_timestamp(cand_ts) else ""
            else:
                asking_fetched_at = ""
        else:
            ask_raw_min = n_data.get("askingMinEok")
            ask_raw_max = n_data.get("askingMaxEok")
            min_spc = n_data.get("minSpc")
            max_spc = n_data.get("maxSpc")
            deal_cnt = n_data.get("dealCnt", 0)
            lease_min_eok = n_data.get("leaseMinEok")
            lease_min_text = n_data.get("leaseMinText") or "-"
            lease_cnt = n_data.get("leaseCnt", 0)
            ask_min, ask_max, ask_adjusted = normalize_asking_range(
                t,
                ask_raw_min,
                ask_raw_max,
                recent_deals,
                recent_avg,
                recent_min,
                recent_max,
                min_spc=min_spc,
                max_spc=max_spc,
            )

        gap_min_eok = round(ask_min - lease_min_eok, 2) if (ask_min and lease_min_eok) else None
        asking_date_known = (not used_prev_ask) or bool(asking_fetched_at)
        jeonse_ratio_pct, jeonse_ratio_source, jeonse_ratio_comparable = compute_jeonse_ratio(
            real_jeonse_avg=real_jeonse_avg,
            avg_1y_eok=price_analytics.get("avg1yEok"),
            lease_min_eok=lease_min_eok,
            asking_min_eok=ask_min,
            asking_adjusted=ask_adjusted,
            asking_date_known=asking_date_known,
            analytics_comparable=analytics_comparable,
            jeonse_area_matched=jeonse_area_matched,
            trade_window_complete=trade_window_complete,
            rent_window_complete=rent_window_complete,
            analytics_area_m2=analytics_area_m2,
            jeonse_area_m2=jeonse_area_m2,
            analytics_as_of=analytics_as_of,
            rent_as_of=rent_as_of,
            used_prev_real=used_prev_real,
            used_prev_jeonse=used_prev_jeonse,
        )

        # 가격 미확인 단지는 0.0으로 명시 (UI에서 결측 판별, 임의 5.5억 대체 금지)
        rep_price = recent_avg or latest_eok or ask_min or 0.0

        if ask_min:
            asking_text = f"최저 {format_eok(ask_min)}" + (
                f" ~ {format_eok(ask_max)}" if ask_max and ask_max != ask_min else ""
            )
        else:
            asking_text = "매물 없음"

        price_meta: Dict[str, Any] = {
            "dealAreaMatched": deal_area_matched,
            "analyticsComparable": analytics_comparable,
            "tradeWindowComplete": trade_window_complete,
            "rentWindowComplete": rent_window_complete,
            "jeonseAreaMatched": jeonse_area_matched,
            "jeonseSourceType": jeonse_source_type,
            "jeonseRatioComparable": jeonse_ratio_comparable,
            "sourceType": real_source_type,
        }
        if analytics_area_m2 is not None:
            price_meta["analyticsAreaM2"] = analytics_area_m2
        if analytics_as_of:
            price_meta["analyticsAsOf"] = analytics_as_of
        if jeonse_area_m2 is not None:
            price_meta["jeonseAreaM2"] = jeonse_area_m2
        if rent_as_of:
            price_meta["rentAsOf"] = rent_as_of
        if resolved_flags.get(aid, False):
            price_meta["molitCodeResolved"] = True
        if ask_adjusted:
            price_meta["askingAdjusted"] = True
            price_meta["askingRawMinEok"] = ask_raw_min
            price_meta["askingRawMaxEok"] = ask_raw_max
        if failed_months:
            price_meta["failedMonths"] = failed_months
        if failed_rent_months:
            price_meta["failedRentMonths"] = failed_rent_months
        if used_prev_real:
            price_meta["usedPreviousReal"] = True
            prev_r_ts = prev_meta.get("realFetchedAt") or ""
            if _is_valid_fetched_timestamp(prev_r_ts):
                price_meta["realFetchedAt"] = prev_r_ts
            elif not prev_meta.get("usedPreviousReal"):
                cand_ts = prev_meta.get("fetchedAt") or prev_updated_at or ""
                price_meta["realFetchedAt"] = cand_ts if _is_valid_fetched_timestamp(cand_ts) else ""
            else:
                price_meta["realFetchedAt"] = ""
        if used_prev_jeonse:
            price_meta["usedPreviousJeonse"] = True
            prev_j_ts = prev_meta.get("jeonseFetchedAt") or ""
            if _is_valid_fetched_timestamp(prev_j_ts):
                price_meta["jeonseFetchedAt"] = prev_j_ts
            elif not prev_meta.get("usedPreviousJeonse"):
                cand_ts = prev_meta.get("fetchedAt") or prev_updated_at or ""
                price_meta["jeonseFetchedAt"] = cand_ts if _is_valid_fetched_timestamp(cand_ts) else ""
            else:
                price_meta["jeonseFetchedAt"] = ""
        if used_prev_ask:
            price_meta["usedPreviousAsking"] = True
            price_meta["askingFetchedAt"] = asking_fetched_at

        items[aid] = {
            "id": aid,
            "name": t["name"],
            "naverHscpNo": t["naver_hscp_no"],
            "targetPyeong": t["target_pyeong"],
            "priceNum": rep_price,
            "realPriceLatestEok": latest_eok,
            "realPriceLatestText": real_price_text,
            "realPriceAvgEok": recent_avg,
            "realPriceRangeText": real_range_text,
            "totalDealsYear": total_deals_year,
            "recentDeals": recent_deals,
            "priceAnalytics": price_analytics,
            "realJeonseLatestEok": real_jeonse_latest,
            "realJeonseLatestText": real_jeonse_latest_text,
            "realJeonseAvgEok": real_jeonse_avg,
            "realJeonseNewAvgEok": real_jeonse_new_avg,
            "realJeonseCount": real_jeonse_count,
            "recentJeonseDeals": recent_jeonse_deals[:3],
            "jeonseRatioPct": jeonse_ratio_pct,
            "jeonseRatioSource": jeonse_ratio_source,
            "askingMinEok": ask_min,
            "askingMaxEok": ask_max,
            "askingPriceText": asking_text,
            "dealArticleCount": deal_cnt,
            "leaseMinEok": lease_min_eok,
            "leaseMinText": lease_min_text,
            "leaseArticleCount": lease_cnt,
            "gapMinEok": gap_min_eok,
            "priceMeta": price_meta,
        }
        if used_prev_real:
            prev_real_cnt += 1
        elif fetch_ok:
            fresh_real_cnt += 1
        if used_prev_jeonse:
            prev_jeonse_cnt += 1
        elif jeonse_fetch_ok:
            fresh_jeonse_cnt += 1
        if used_prev_ask:
            prev_ask_cnt += 1
        elif bool(n_data):
            fresh_ask_cnt += 1

    return {
        "updatedAt": now_str,
        "source": "국토교통부 실거래가 공개시스템(rt.molit.go.kr) & 네이버 부동산(m.land.naver.com)",
        "collectionStats": {
            "totalCount": len(APARTMENT_TARGETS),
            "freshRealCount": fresh_real_cnt,
            "freshJeonseCount": fresh_jeonse_cnt,
            "freshAskingCount": fresh_ask_cnt,
            "usedPrevRealCount": prev_real_cnt,
            "usedPrevJeonseCount": prev_jeonse_cnt,
            "usedPrevAskingCount": prev_ask_cnt,
            "resolvedMolitCodeCount": resolved_code_cnt,
        },
        "apartments": items,
    }


def upload_to_gist(payload: Dict[str, Any], token: str, gist_id: str) -> bool:
    url = f"https://api.github.com/gists/{gist_id}"
    body = json.dumps({
        "description": f"삼성전자 H3 아파트 실거래가 & 호가 ({payload['updatedAt']})",
        "files": {
            "prices.json": {
                "content": json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False)
            }
        }
    }, allow_nan=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="PATCH",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "H3-Apartment-Updater",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            res = json.loads(resp.read().decode("utf-8"))
            raw_url = res["files"]["prices.json"]["raw_url"]
            print(f"[성공] GitHub Gist 업로드 완료! Raw URL: {raw_url}")
            return True
    except Exception as e:
        print(f"[오류] GitHub Gist 업로드 실패: {_redact_secret(e, token)}")
        return False


def inject_into_html(payload: Dict[str, Any], html_path: str = "index.html") -> bool:
    """build_html.inject_prices_into_html 공용 함수를 통해 안전하게 주입·검증."""
    ok = inject_prices_into_html(payload, html_path)
    if ok:
        print(f"[완료] '{html_path}' 내장 스냅샷(EMBEDDED_PRICES_DATA) 갱신 및 일치 검증 완료!")
    return ok


def load_github_config(config_path: str = "github_config.json") -> Dict[str, Any]:
    if not os.path.exists(config_path):
        return {}
    try:
        with open(config_path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        print(f"[경고] '{config_path}' 로드 실패: {type(e).__name__}")
        return {}


def push_to_github_repo(updated_at: str, config_path: str = "github_config.json") -> bool:
    """수동 푸시 전용 (자동 리베이스 금지 — 원격과 충돌 시 안전하게 중단)."""
    cfg = load_github_config(config_path)
    token = cfg.get("github_token") or os.environ.get("GITHUB_TOKEN", "")
    repo_url = cfg.get("repo_url", "https://github.com/woochn/H3_apartment.git")
    branch = cfg.get("branch", "main")

    if not token:
        print("[알림] GitHub 토큰이 설정되지 않아 푸시를 건너뜁니다.")
        return False

    basic_auth = base64.b64encode(f"x-access-token:{token}".encode("utf-8")).decode("ascii")

    def _redact(msg: Any) -> str:
        s = str(msg)
        if basic_auth:
            s = s.replace(basic_auth, "[REDACTED]")
        if token:
            s = s.replace(token, "[REDACTED]")
        return s

    try:
        # 데이터 산출물 2종만 정확히 스테이징
        subprocess.run(["git", "add", "prices.json", "index.html"], check=True)
        staged = subprocess.run(["git", "diff", "--cached", "--name-only"], capture_output=True, text=True, check=True).stdout.splitlines()
        if any("github_config.json" in s or "secret" in s for s in staged):
            subprocess.run(["git", "reset", "HEAD", "github_config.json"], check=False)
            raise RuntimeError("보안 경고: github_config.json이 스테이징에 감지되어 푸시를 중단했습니다.")

        if not staged:
            print("[알림] 변경된 데이터 파일이 없어 커밋을 건너뜁니다.")
            return True

        subprocess.run(
            ["git", "commit", "-m", f"chore: 실거래가 및 네이버 호가 수동 업데이트 ({updated_at})"],
            check=True,
        )
        # pull --rebase -X theirs 절대 금지: 일반 push 실패 시 명시적으로 중단
        subprocess.run(
            [
                "git",
                "-c",
                f"http.extraheader=AUTHORIZATION: basic {basic_auth}",
                "push",
                "-u",
                "origin",
                branch,
            ],
            check=True,
        )
        print(f"[성공] GitHub 저장소({repo_url}) 푸시 완료!")
        return True
    except subprocess.CalledProcessError as e:
        print(f"[오류] Git 푸시 실패 (원격 변경이 있으면 최신 pull 후 재수집하세요): {_redact(e)}")
        return False
    except Exception as e:
        print(f"[오류] GitHub 푸시 실패: {_redact(e)}")
        return False


def main():
    parser = argparse.ArgumentParser(description="H3 아파트 실거래가 & 호가 업데이트 스크립트 (V2)")
    parser.add_argument("--output", default="prices.json", help="출력 JSON 파일 경로")
    parser.add_argument("--html", default="index.html", help="내장 스냅샷을 갱신할 HTML 파일 경로")
    parser.add_argument("--config", default="github_config.json", help="GitHub 설정 JSON 파일 경로")
    parser.add_argument("--no-push", action="store_true", help="GitHub 저장소 푸시 생략 (기본값)")
    parser.add_argument("--push", action="store_true", help="수동으로 원격 저장소에 커밋·푸시 (정기 배포는 GitHub Actions 사용 권장)")
    parser.add_argument("--gist", action="store_true", help="GitHub Gist에 자동 업로드")
    args = parser.parse_args()

    payload = build_prices_payload(config_path=args.config, prev_prices_path=args.output)

    atomic_write_text(
        Path(args.output),
        json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
    )
    print(f"\n[완료] '{args.output}' 저장 완료 (기준일시: {payload['updatedAt']})")

    if not inject_into_html(payload, args.html):
        raise RuntimeError(f"'{args.html}' 내장 스냅샷 주입 실패")

    for aid, info in payload["apartments"].items():
        pa = info.get("priceAnalytics") or {}
        jr = info.get("jeonseRatioPct")
        jr_txt = f"{jr}%({info.get('jeonseRatioSource')})" if jr is not None else "-"
        print(
            f" - {aid:5s} | {info['name']:22s} | "
            f"실거래(평균 {format_eok(info['realPriceAvgEok'])} / 1년최고 {format_eok(pa.get('peak1yEok'))} / 직전 {info['realPriceLatestText']}) | "
            f"전세({format_eok(info.get('realJeonseAvgEok'))} / 전세가율 {jr_txt}) | "
            f"호가({info['askingPriceText']}, {info['dealArticleCount']}건)"
        )

    if args.push and not args.no_push:
        push_to_github_repo(payload["updatedAt"], args.config)
    else:
        print("[알림] 정기 자동 배포는 GitHub Actions로 단일화되어 로컬 자동 푸시를 생략했습니다. (수동 푸시: --push)")

    if args.gist:
        cfg = load_github_config(args.config)
        token = cfg.get("github_token") or os.environ.get("GITHUB_TOKEN", "").strip()
        gist_id = cfg.get("gist_id") or os.environ.get("GIST_ID", "").strip()
        if not token or not gist_id:
            print("[경고] --gist 옵션 사용 시 github_config.json 또는 환경변수에 토큰과 gist_id가 필요합니다.")
        else:
            upload_to_gist(payload, token, gist_id)


if __name__ == "__main__":
    main()
