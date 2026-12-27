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


def get_kst_now() -> datetime.datetime:
    return datetime.datetime.now(KST)


def load_apartment_targets(static_path: str | Path | None = None) -> List[Dict[str, Any]]:
    """data/static_apartments.json 단일 원본에서 수집용 타겟 리스트를 생성."""
    path = Path(static_path) if static_path else (BASE_DIR / "data/static_apartments.json")
    raw_list = json.loads(path.read_text(encoding="utf-8"))
    targets: List[Dict[str, Any]] = []
    for a in raw_list:
        c = a["collector"]
        item: Dict[str, Any] = {
            "id": a["id"],
            "name": a["name"],
            "molit_led": c["molit_led"],
            "molit_code": c.get("molit_code", ""),
            "naver_hscp_no": a.get("naverHscpNo", ""),
            "lat": float(a["lat"]),
            "lng": float(a["lng"]),
            "area_min": float(c["area_min"]),
            "area_max": float(c["area_max"]),
            "target_pyeong": c.get("target_pyeong") or a.get("sizeText", ""),
        }
        if c.get("molit_kw"):
            item["molit_kw"] = c["molit_kw"]
        targets.append(item)
    return targets


APARTMENT_TARGETS: List[Dict[str, Any]] = load_apartment_targets()


def parse_korean_price_to_eok(raw: Optional[str]) -> Optional[float]:
    """'6<em class=...>억</em> 8,500', '5.5억' 또는 '53,500' 형태를 억 단위 float로 변환."""
    if not raw:
        return None
    clean = re.sub(r"<[^>]+>", "", str(raw)).strip()
    if not clean or clean in {"0", "-", "null"}:
        return None

    if "억" in clean:
        parts = clean.split("억")
        eok_str = parts[0].replace(",", "").strip() or "0"
        try:
            eok = float(eok_str)
        except ValueError:
            return None
        man_str = parts[1].replace(",", "").strip() if len(parts) > 1 else ""
        man = int(man_str) if man_str.isdigit() else 0
        return round(eok + man / 10000.0, 2)
    else:
        num_str = clean.replace(",", "").strip()
        if num_str.isdigit():
            return round(int(num_str) / 10000.0, 2)
    return None


def format_eok(val: Optional[float]) -> str:
    if val is None:
        return "-"
    return f"{val:.2f}".rstrip("0").rstrip(".") + "억"


_THREAD_LOCAL = threading.local()
_OPENAPI_ITEMS_CACHE: Dict[Tuple[str, str], Optional[List[Dict[str, str]]]] = {}
_OPENAPI_CACHE_LOCK = threading.Lock()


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


def get_recent_deal_ymds(months: int = 6) -> List[str]:
    """KST 오늘 날짜 기준으로 최근 N개월의 YYYYMM 목록을 최신순으로 반환."""
    today = get_kst_now().date()
    ymds: List[str] = []
    total_months = today.year * 12 + (today.month - 1)
    for i in range(months):
        ym = total_months - i
        y, m = divmod(ym, 12)
        ymds.append(f"{y:04d}{m + 1:02d}")
    return ymds


def create_molit_opener():
    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    opener.addheaders = [
        ("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"),
        ("Referer", "https://rt.molit.go.kr/pt/gis/gis.do"),
        ("X-Requested-With", "XMLHttpRequest"),
    ]
    try:
        _retry_with_backoff(
            lambda: opener.open("https://rt.molit.go.kr/pt/gis/gis.do", timeout=10).read(),
            max_attempts=2,
            label="molit_session",
        )
    except Exception as e:
        print(f"[경고] 국토부 세션 초기화 실패: {e}")
    return opener


def _get_thread_molit_opener():
    opener = getattr(_THREAD_LOCAL, "molit_opener", None)
    if opener is None:
        opener = create_molit_opener()
        _THREAD_LOCAL.molit_opener = opener
    return opener


def _summarize_deal_history(
    history: List[Dict[str, Any]],
    total_count: Optional[int] = None,
    *,
    area_matched: bool = True,
    source_type: str = "molit_web",
    fetch_ok: bool = True,
    failed_months: Optional[List[str]] = None,
) -> Dict[str, Any]:
    history.sort(key=lambda x: x["date"], reverse=True)
    recent_5 = history[:5]
    recent_prices = [h["priceEok"] for h in recent_5]
    return {
        "totalDealsYear": total_count if total_count is not None else len(history),
        "latestDeal": history[0] if history else None,
        "recentAvgEok": round(statistics.mean(recent_prices), 2) if recent_prices else None,
        "recentMinEok": min(recent_prices) if recent_prices else None,
        "recentMaxEok": max(recent_prices) if recent_prices else None,
        "recentDeals": recent_5,
        "dealAreaMatched": area_matched,
        "sourceType": source_type,
        "fetchOk": fetch_ok,
        "failedMonths": failed_months or [],
    }


def fetch_molit_transactions(opener, target: Dict[str, Any], year: Optional[str] = None) -> Dict[str, Any]:
    """국토교통부 실거래가 공개시스템(rt.molit.go.kr)에서 단지별 실거래 내역 조회."""
    base_year = year or str(get_kst_now().year)
    years_to_try = [base_year, str(int(base_year) - 1)]
    amin, amax = target["area_min"], target["area_max"]

    for yr in years_to_try:
        dtl_data = urllib.parse.urlencode({
            "srhThingSecd": "A",
            "srhDelngSecd": "1",
            "dtlLi": target["molit_led"],
            "dtlYear": yr,
            "dtlMon": "",
            "dtlArea": "",
            "dtlAmount": "",
            "dtlLfstsMtht": "",
            "srhAprpnHsmpCode": target["molit_code"],
            "dtlGbn1": "1",
            "dtlGbn2": "1",
        }).encode("utf-8")

        raw_bytes = _retry_with_backoff(
            lambda d=dtl_data: opener.open("https://rt.molit.go.kr/pt/gis/ptDtl.do", data=d, timeout=12).read(),
            max_attempts=3,
            base_delay=0.7,
            label=f"molit_web:{target['id']}:{yr}",
        )
        res = json.loads(raw_bytes.decode("utf-8"))
        raw_list = res.get("danjiList", [])

        # 취소(해제)되지 않은 정상 거래만 필터링
        valid_rows = [r for r in raw_list if r.get("relisDe", "-") == "-"]
        if not valid_rows:
            continue

        # 타겟 전용면적 필터링 (없으면 전체 면적 거래 사용하되 area_matched=False 기록)
        area_rows = [
            r for r in valid_rows
            if amin <= (_to_float(r.get("prvuseAr")) or 0.0) <= amax
        ]
        area_matched = bool(area_rows)
        use_rows = area_rows if area_rows else valid_rows

        history = []
        for r in use_rows:
            p_eok = parse_korean_price_to_eok(r.get("thingAmount"))
            if p_eok is None:
                continue
            c_date = str(r.get("cntrctDe", ""))
            formatted_date = (
                f"{c_date[:4]}.{c_date[4:6]}.{c_date[6:8]}"
                if len(c_date) == 8 else c_date
            )
            history.append({
                "date": formatted_date,
                "priceEok": p_eok,
                "priceText": format_eok(p_eok),
                "rawAmount": r.get("thingAmount"),
                "areaM2": round(_to_float(r.get("prvuseAr")) or 0.0, 1),
                "floor": str(r.get("floorCo", "-")),
                "dealType": r.get("brkrAt", "중개거래"),
            })

        if history:
            return _summarize_deal_history(
                history,
                total_count=len(use_rows),
                area_matched=area_matched,
                source_type="molit_web",
                fetch_ok=True,
            )

    return _summarize_deal_history([], total_count=0, area_matched=True, source_type="molit_web", fetch_ok=True)


def _fetch_openapi_month_items(lawd_cd: str, deal_ymd: str, service_key: str) -> List[Dict[str, str]]:
    """단일 시군구(5자리)·계약월(YYYYMM) OpenAPI 거래 목록을 파싱·검증하여 반환."""
    items: List[Dict[str, str]] = []
    page_no = 1
    num_rows = 1000
    while True:
        url = (
            f"https://apis.data.go.kr/1613000/RTMSDataSvcAptTradeDev/getRTMSDataSvcAptTradeDev?"
            f"serviceKey={service_key}&LAWD_CD={lawd_cd}&DEAL_YMD={deal_ymd}&pageNo={page_no}&numOfRows={num_rows}"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})

        def _fetch_and_parse(r=req, pno=page_no):
            xml_data = urllib.request.urlopen(r, timeout=15).read().decode("utf-8")
            root = ET.fromstring(xml_data)
            result_code = (root.findtext(".//resultCode") or "").strip()
            if not result_code or result_code not in {"00", "000"}:
                result_msg = (root.findtext(".//resultMsg") or "missing resultCode").strip()
                raise RuntimeError(f"OpenAPI 오류 응답 ({lawd_cd}/{deal_ymd} p.{pno}): {result_code or 'NONE'} {result_msg}")
            page_items = root.findall(".//item")
            total_count = int((root.findtext(".//totalCount") or "0").strip() or "0")
            if total_count > 0 and not page_items:
                raise RuntimeError(f"OpenAPI 응답 누락 ({lawd_cd}/{deal_ymd} p.{pno}: totalCount={total_count}, items=0)")
            return page_items, total_count

        page_items, total_count = _retry_with_backoff(
            _fetch_and_parse,
            max_attempts=4,
            base_delay=0.8,
            label=f"openapi:{lawd_cd}:{deal_ymd}:p{page_no}",
        )

        for item in page_items:
            items.append({
                "umdCd": (item.findtext("umdCd") or "").strip(),
                "aptNm": (item.findtext("aptNm") or "").strip(),
                "cdealType": (item.findtext("cdealType") or "").strip(),
                "excluUseAr": (item.findtext("excluUseAr") or "0").strip(),
                "dealAmount": (item.findtext("dealAmount") or "").strip(),
                "dealYear": (item.findtext("dealYear") or "").strip(),
                "dealMonth": (item.findtext("dealMonth") or "").strip(),
                "dealDay": (item.findtext("dealDay") or "").strip(),
                "floor": (item.findtext("floor") or "-").strip(),
                "dealingGbn": (item.findtext("dealingGbn") or "중개거래").strip(),
            })

        if total_count == 0 or page_no * num_rows >= total_count:
            break
        page_no += 1

    return items


def _get_openapi_items(lawd_cd: str, deal_ymd: str, service_key: str) -> Tuple[bool, List[Dict[str, str]]]:
    """(성공여부, 거래목록) 반환 — 정상 0건과 수집 실패를 엄격히 구분."""
    key = (lawd_cd, deal_ymd)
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
        print(f"  [경고] OpenAPI 월 조회 실패 {key}: {e}")
        with _OPENAPI_CACHE_LOCK:
            _OPENAPI_ITEMS_CACHE[key] = None
        return False, []


def prefetch_openapi_cache(targets: List[Dict[str, Any]], service_key: str, deal_ymds: List[str]) -> None:
    """고유 시군구(5자리) × 최근 N개월 조합을 병렬 프리페치하여 캐시에 저장."""
    if not service_key:
        return
    lawds = sorted({t["molit_led"][:5] for t in targets})
    tasks = [(lawd, ymd) for lawd in lawds for ymd in deal_ymds if (lawd, ymd) not in _OPENAPI_ITEMS_CACHE]
    if not tasks:
        return

    with ThreadPoolExecutor(max_workers=3) as executor:
        future_map = {
            executor.submit(_fetch_openapi_month_items, lawd, ymd, service_key): (lawd, ymd)
            for lawd, ymd in tasks
        }
        for future in as_completed(future_map):
            pair = future_map[future]
            try:
                items = future.result()
                with _OPENAPI_CACHE_LOCK:
                    _OPENAPI_ITEMS_CACHE[pair] = items
            except Exception as e:
                print(f"  [경고] OpenAPI 프리페치 실패 {pair}: {e}")
                with _OPENAPI_CACHE_LOCK:
                    _OPENAPI_ITEMS_CACHE[pair] = None


def _is_partial_match_allowed(kw: str, apt_nm: str) -> bool:
    if kw not in apt_nm:
        return False
    if kw == "광교호반베르디움" and "트라엘" in apt_nm:
        return False
    if kw == "광교E편한세상" and "2차" in apt_nm:
        return False
    return True


def fetch_molit_openapi_fallback(
    target: Dict[str, Any],
    service_key: str,
    deal_ymds: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """공공데이터포털 OpenAPI(RTMSDataSvcAptTradeDev) 캐시/병렬 조회."""
    if deal_ymds is None:
        deal_ymds = get_recent_deal_ymds(6)
    lawd_cd = target["molit_led"][:5]
    target_umd = target["molit_led"][5:]
    amin, amax = target["area_min"], target["area_max"]
    kw = (target.get("molit_kw") or target["name"].split()[0][:4]).replace(" ", "").upper()

    raw_items: List[Dict[str, str]] = []
    failed_months: List[str] = []
    for deal_ymd in deal_ymds:
        ok, month_items = _get_openapi_items(lawd_cd, deal_ymd, service_key)
        if not ok:
            failed_months.append(deal_ymd)
        else:
            raw_items.extend(month_items)

    # 해제 거래(cdealType == "O") 명시 제외
    valid_items = [it for it in raw_items if it["cdealType"] != "O"]

    umd_matches = [
        it for it in valid_items
        if it["umdCd"] == target_umd and _is_partial_match_allowed(kw, it["aptNm"].replace(" ", "").upper())
    ]
    candidates = umd_matches if umd_matches else [
        it for it in valid_items
        if _is_partial_match_allowed(kw, it["aptNm"].replace(" ", "").upper())
    ]

    exact_candidates = [it for it in candidates if it["aptNm"].replace(" ", "").upper() == kw]
    matched_items = exact_candidates if exact_candidates else candidates

    area_items: List[Dict[str, str]] = []
    for it in matched_items:
        area = _to_float(it["excluUseAr"]) or 0.0
        if amin <= area <= amax:
            area_items.append(it)
    area_matched = bool(area_items)
    use_items = area_items if area_items else matched_items

    history: List[Dict[str, Any]] = []
    for it in use_items:
        p_eok = parse_korean_price_to_eok(it["dealAmount"])
        if p_eok is None:
            continue
        area = _to_float(it["excluUseAr"]) or 0.0
        y = it["dealYear"]
        m = it["dealMonth"].zfill(2)
        d = it["dealDay"].zfill(2)
        history.append({
            "date": f"{y}.{m}.{d}",
            "priceEok": p_eok,
            "priceText": format_eok(p_eok),
            "rawAmount": it["dealAmount"],
            "areaM2": round(area, 1),
            "floor": it["floor"] or "-",
            "dealType": it["dealingGbn"] or "중개거래",
        })

    return _summarize_deal_history(
        history,
        area_matched=area_matched,
        source_type="molit_openapi",
        fetch_ok=(len(failed_months) == 0),
        failed_months=failed_months,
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
            print(f"[경고] 네이버 호가 조회 실패 ({cortar} p.{page}): {e}")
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
            print(f"[경고] 네이버 호가 수집 오류 ({cortar}): {e}")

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
) -> Tuple[str, Dict[str, Any]]:
    aid = t["id"]
    try:
        res = (
            fetch_molit_transactions(_get_thread_molit_opener(), t, year=current_year)
            if t.get("molit_code")
            else {"fetchOk": False}
        )
        if not res.get("latestDeal") and openapi_key:
            res = fetch_molit_openapi_fallback(t, openapi_key, deal_ymds=recent_ymds)
        return aid, res
    except Exception as e:
        print(f"  [경고] {t['name']} 웹 조회 실패({e}), OpenAPI 폴백 시도...")
        if openapi_key:
            try:
                return aid, fetch_molit_openapi_fallback(t, openapi_key, deal_ymds=recent_ymds)
            except Exception as e2:
                print(f"  [오류] {t['name']} OpenAPI 조회 실패: {e2}")
                return aid, {"fetchOk": False}
        return aid, {"fetchOk": False}


def build_prices_payload(config_path: str = "github_config.json", prev_prices_path: str = "prices.json") -> Dict[str, Any]:
    prev_apartments: Dict[str, Any] = {}
    if prev_prices_path and os.path.exists(prev_prices_path):
        try:
            with open(prev_prices_path, "r", encoding="utf-8") as f:
                prev_apartments = json.load(f).get("apartments", {})
        except Exception:
            prev_apartments = {}

    print("1/2 국토교통부 실거래가 공개시스템(rt.molit.go.kr & OpenAPI) 병렬 조회 중...")
    cfg = load_github_config(config_path)
    openapi_key = os.environ.get("MOLIT_SERVICE_KEY") or cfg.get("molit_openapi", {}).get("service_key", "")
    recent_ymds = get_recent_deal_ymds(6)
    now_dt = get_kst_now()
    current_year = str(now_dt.year)

    if openapi_key:
        prefetch_openapi_cache(APARTMENT_TARGETS, openapi_key, recent_ymds)

    molit_results: Dict[str, Dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=3) as executor:
        futures = [
            executor.submit(_fetch_single_target_molit, t, openapi_key, recent_ymds, current_year)
            for t in APARTMENT_TARGETS
        ]
        for future in as_completed(futures):
            aid, res = future.result()
            molit_results[aid] = res

    print("2/2 네이버 부동산 모바일 API(m.land.naver.com) 호가 조회 중...")
    naver_by_hscp = fetch_naver_asking_prices(APARTMENT_TARGETS)

    now_str = now_dt.strftime("%Y-%m-%d %H:%M")
    now_iso = now_dt.isoformat(timespec="seconds")
    items: Dict[str, Any] = {}
    fresh_real_cnt = 0
    fresh_ask_cnt = 0
    prev_real_cnt = 0
    prev_ask_cnt = 0

    for t in APARTMENT_TARGETS:
        aid = t["id"]
        prev_item = prev_apartments.get(aid, {})
        prev_meta = prev_item.get("priceMeta") or {}
        m_data = molit_results.get(aid, {})
        n_data = naver_by_hscp.get(t["naver_hscp_no"], {})

        fetch_ok = bool(m_data.get("fetchOk", False))
        failed_months = list(m_data.get("failedMonths") or [])
        latest = m_data.get("latestDeal")
        used_prev_real = False

        # 수집 실패 또는 부분 월 누락 시에만 기존 정상 요약 유지 (정상 0건 응답·해제 거래 부활 방지)
        should_keep_prev_real = (
            bool(prev_item.get("recentDeals"))
            and ((not fetch_ok) or (not latest and not fetch_ok) or (len(failed_months) > 0))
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
        else:
            latest_eok = latest["priceEok"] if latest else None
            recent_avg = m_data.get("recentAvgEok")
            recent_min = m_data.get("recentMinEok")
            recent_max = m_data.get("recentMaxEok")
            recent_deals = m_data.get("recentDeals", [])
            total_deals_year = m_data.get("totalDealsYear", 0)
            deal_area_matched = bool(m_data.get("dealAreaMatched", True))
            real_source_type = m_data.get("sourceType", "none") if latest else "none"
            if latest:
                real_price_text = f"{latest['priceText']} ({latest['date'][2:]} · {latest['floor']}층)"
                if recent_min and recent_max and recent_min != recent_max:
                    real_range_text = f"{format_eok(recent_min)} ~ {format_eok(recent_max)}"
                else:
                    real_range_text = latest["priceText"]
            else:
                real_price_text = "최근 거래 없음"
                real_range_text = "-"

        used_prev_ask = False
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

        # 가격 미확인 단지는 0.0으로 명시 (UI에서 결측 판별, 임의 5.5억 대체 금지)
        rep_price = recent_avg or latest_eok or ask_min or 0.0

        if ask_min:
            asking_text = f"최저 {format_eok(ask_min)}" + (
                f" ~ {format_eok(ask_max)}" if ask_max and ask_max != ask_min else ""
            )
        else:
            asking_text = "매물 없음"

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
            "askingMinEok": ask_min,
            "askingMaxEok": ask_max,
            "askingPriceText": asking_text,
            "dealArticleCount": deal_cnt,
            "leaseMinEok": lease_min_eok,
            "leaseMinText": lease_min_text,
            "leaseArticleCount": lease_cnt,
            "gapMinEok": gap_min_eok,
            "priceMeta": {
                "dealAreaMatched": deal_area_matched,
                "dealSampleCount": len(recent_deals),
                "askingRawMinEok": ask_raw_min,
                "askingRawMaxEok": ask_raw_max,
                "askingAdjusted": ask_adjusted,
                "askingAreaVerified": False,
                "usedPreviousReal": used_prev_real,
                "usedPreviousAsking": used_prev_ask,
                "sourceType": real_source_type,
                "failedMonths": failed_months,
                "realFetchedAt": prev_meta.get("realFetchedAt", prev_meta.get("fetchedAt", "")) if used_prev_real else now_iso,
                "askingFetchedAt": prev_meta.get("askingFetchedAt", prev_meta.get("fetchedAt", "")) if used_prev_ask else now_iso,
                "fetchedAt": now_iso,
            },
        }
        if used_prev_real:
            prev_real_cnt += 1
        elif fetch_ok:
            fresh_real_cnt += 1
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
            "freshAskingCount": fresh_ask_cnt,
            "usedPrevRealCount": prev_real_cnt,
            "usedPrevAskingCount": prev_ask_cnt,
        },
        "apartments": items,
    }


def upload_to_gist(payload: Dict[str, Any], token: str, gist_id: str) -> bool:
    url = f"https://api.github.com/gists/{gist_id}"
    body = json.dumps({
        "description": f"삼성전자 H3 아파트 실거래가 & 호가 ({payload['updatedAt']})",
        "files": {
            "prices.json": {
                "content": json.dumps(payload, ensure_ascii=False, indent=2)
            }
        }
    }).encode("utf-8")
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
        print(f"[오류] GitHub Gist 업로드 실패: {e}")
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
        print(f"[경고] '{config_path}' 로드 실패: {e}")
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

    atomic_write_text(Path(args.output), json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    print(f"\n[완료] '{args.output}' 저장 완료 (기준일시: {payload['updatedAt']})")

    if not inject_into_html(payload, args.html):
        raise RuntimeError(f"'{args.html}' 내장 스냅샷 주입 실패")

    for aid, info in payload["apartments"].items():
        print(
            f" - {aid:5s} | {info['name']:22s} | "
            f"실거래(평균 {format_eok(info['realPriceAvgEok'])} / 직전 {info['realPriceLatestText']}) | "
            f"네이버호가({info['askingPriceText']}, 매물 {info['dealArticleCount']}건)"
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
