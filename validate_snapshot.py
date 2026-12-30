#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
스냅샷·정적 데이터·HTML 무결성 통합 검증기 (validate_snapshot.py)
- GitHub Actions 배포 직전 및 로컬 개발 후 회귀 검증용
- 불일치/누락 감지 시 0이 아닌 종료 코드로 즉시 중단
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import re
import sys
from pathlib import Path

from build_html import (
    BASE_DIR,
    PRICES_END_MARKER,
    PRICES_START_MARKER,
    extract_embedded_prices,
)

YM_PATTERN = re.compile(r"^\d{4}\.(0[1-9]|1[0-2])$")
DATE_PATTERN = re.compile(r"^(\d{4})\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])$")
ISO_DATE_PATTERN = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$")
FETCHED_TS_PATTERN = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:[+-]\d{2}:?\d{2}|Z)?)?$"
)
VALID_JEONSE_RATIO_SOURCES = {"molit_rent", "naver_asking"}
AREA_COHORT_TOLERANCE_M2 = 3.0


def _is_valid_fetched_timestamp(val: object) -> bool:
    if not isinstance(val, str):
        return False
    m = FETCHED_TS_PATTERN.match(val.strip())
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


def _is_strict_int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _is_finite_number(v: object) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _parse_calendar_date(val: object) -> datetime.date | None:
    if not isinstance(val, str):
        return None
    m = DATE_PATTERN.match(val)
    if not m:
        return None
    try:
        return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def _parse_iso_date(val: object) -> datetime.date | None:
    if not isinstance(val, str):
        return None
    m = ISO_DATE_PATTERN.match(val)
    if not m:
        return None
    try:
        return datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def _validate_deal_list(
    aid: str,
    field_name: str,
    deals: object,
    max_len: int,
    errors: list[str],
    ref_date: datetime.date | None = None,
) -> None:
    if not isinstance(deals, list):
        errors.append(f"{aid}: {field_name}가 배열이 아님")
        return
    if len(deals) > max_len:
        errors.append(f"{aid}: {field_name} 길이 초과 ({len(deals)} > {max_len})")
    prev_dt: datetime.date | None = None
    for idx, d in enumerate(deals):
        if not isinstance(d, dict):
            errors.append(f"{aid}: {field_name}[{idx}]가 객체가 아님")
            continue
        pe = d.get("priceEok")
        if not _is_finite_number(pe) or pe <= 0:
            errors.append(f"{aid}: {field_name}[{idx}].priceEok 오류 ({pe!r})")
        dt = _parse_calendar_date(d.get("date"))
        if dt is None:
            errors.append(f"{aid}: {field_name}[{idx}].date 달력 날짜 오류 ({d.get('date')!r})")
        else:
            if ref_date is not None and dt > ref_date:
                errors.append(f"{aid}: {field_name}[{idx}].date가 기준일({ref_date})을 초과 ({dt})")
            if prev_dt is not None and dt > prev_dt:
                errors.append(f"{aid}: {field_name} 날짜 내림차순 위반 ({prev_dt} < {dt})")
            prev_dt = dt
        if "areaM2" in d and d["areaM2"] is not None:
            if not _is_finite_number(d["areaM2"]) or d["areaM2"] <= 0:
                errors.append(f"{aid}: {field_name}[{idx}].areaM2 오류 ({d['areaM2']!r})")


def _validate_item_analytics_and_rent(
    aid: str,
    p: dict,
    static_apt: dict | None,
    errors: list[str],
    warnings: list[str],
) -> tuple[bool, bool, bool]:
    """신규 priceAnalytics 및 전세 실거래·전세가율 필드 검증 (구버전 누락 허용, 존재 시 엄격 검증)."""
    meta = p.get("priceMeta") if isinstance(p.get("priceMeta"), dict) else {}
    has_analytics_1y = False
    has_molit_rent = False
    has_any_ratio = False

    as_of_date = _parse_iso_date(meta.get("analyticsAsOf")) if meta.get("analyticsAsOf") else None
    if meta.get("analyticsAsOf") and as_of_date is None:
        errors.append(f"{aid}: priceMeta.analyticsAsOf 날짜 형식 오류 ({meta.get('analyticsAsOf')!r})")
    rent_as_of_date = _parse_iso_date(meta.get("rentAsOf")) if meta.get("rentAsOf") else None
    if meta.get("rentAsOf") and rent_as_of_date is None:
        errors.append(f"{aid}: priceMeta.rentAsOf 날짜 형식 오류 ({meta.get('rentAsOf')!r})")

    # recentDeals 구조·순서·상한 검증 (레거시 포함 공통)
    if "recentDeals" in p and p["recentDeals"] is not None:
        _validate_deal_list(aid, "recentDeals", p["recentDeals"], 5, errors, ref_date=as_of_date)

    ex_areas = [
        float(x) for x in ((static_apt or {}).get("exclusiveAreasM2") or [])
        if _is_finite_number(x) and x > 0
    ]

    # A. priceAnalytics 검증 (선택 필드)
    pa_obj: dict | None = None
    if "priceAnalytics" in p and p["priceAnalytics"] is not None:
        pa = p["priceAnalytics"]
        if not isinstance(pa, dict):
            errors.append(f"{aid}: priceAnalytics가 객체가 아님")
        else:
            pa_obj = pa
            if "windowMonths" in pa and (not _is_strict_int(pa["windowMonths"]) or pa["windowMonths"] != 12):
                errors.append(f"{aid}: priceAnalytics.windowMonths 오류 ({pa.get('windowMonths')!r}, 기대값 12)")

            cnt1y = pa.get("dealCount1y")
            if not _is_strict_int(cnt1y) or cnt1y < 0:
                errors.append(f"{aid}: priceAnalytics.dealCount1y 타입/범위 오류 ({cnt1y!r})")
                cnt1y = 0
            if cnt1y > 0:
                has_analytics_1y = True

            comparable = pa.get("analyticsComparable")
            if comparable is not None and not isinstance(comparable, bool):
                errors.append(f"{aid}: priceAnalytics.analyticsComparable이 bool이 아님")
            if "analyticsComparable" in meta and comparable is not None and bool(meta["analyticsComparable"]) != comparable:
                errors.append(f"{aid}: priceAnalytics.analyticsComparable과 priceMeta 불일치")

            pa_area = pa.get("analyticsAreaM2")
            meta_area = meta.get("analyticsAreaM2")
            if "analyticsAreaM2" in meta and pa_area != meta_area:
                errors.append(f"{aid}: priceAnalytics.analyticsAreaM2({pa_area!r}) != priceMeta.analyticsAreaM2({meta_area!r})")

            for pos_field in ("avg1yEok", "min1yEok", "peak1yEok", "latest1yEok", "latest1yAreaM2", "analyticsAreaM2"):
                v = pa.get(pos_field)
                if v is not None and (not _is_finite_number(v) or v <= 0):
                    errors.append(f"{aid}: priceAnalytics.{pos_field}가 유한 양수가 아님 ({v!r})")

            for man_pos_field in ("min1yMan", "peak1yMan"):
                mv = pa.get(man_pos_field)
                if mv is not None and (not _is_strict_int(mv) or mv <= 0):
                    errors.append(f"{aid}: priceAnalytics.{man_pos_field}가 양의 정수가 아님 ({mv!r})")

            if pa.get("latestDeltaMan") is not None and not _is_strict_int(pa["latestDeltaMan"]):
                errors.append(f"{aid}: priceAnalytics.latestDeltaMan이 정수가 아님 ({pa['latestDeltaMan']!r})")

            if comparable is True and _is_finite_number(pa_area) and ex_areas:
                if not any(abs(float(pa_area) - ex) <= AREA_COHORT_TOLERANCE_M2 for ex in ex_areas):
                    errors.append(
                        f"{aid}: analyticsAreaM2({pa_area})가 지정 exclusiveAreasM2({ex_areas}) ±3㎡ 범위를 벗어남"
                    )

            for date_field in ("min1yDate", "peak1yDate", "priorDealDate", "latest1yDate"):
                dv = pa.get(date_field)
                if dv is not None:
                    dt = _parse_calendar_date(dv)
                    if dt is None:
                        errors.append(f"{aid}: priceAnalytics.{date_field} 달력 날짜 오류 ({dv!r})")
                    elif as_of_date is not None:
                        lower_bound = as_of_date - datetime.timedelta(days=364)
                        if dt > as_of_date or dt < lower_bound:
                            errors.append(
                                f"{aid}: priceAnalytics.{date_field}({dv})가 365일 범위({lower_bound}~{as_of_date})를 벗어남"
                            )

            for signed_field in ("vsPeakPct", "latestDeltaEok", "latestDeltaPct"):
                sv = pa.get(signed_field)
                if sv is not None and not _is_finite_number(sv):
                    errors.append(f"{aid}: priceAnalytics.{signed_field}가 유한 숫자가 아님 ({sv!r})")

            min1y = pa.get("min1yEok")
            peak1y = pa.get("peak1yEok")
            latest1y = pa.get("latest1yEok")
            latest1y_area = pa.get("latest1yAreaM2")
            min1y_man = pa.get("min1yMan")
            peak1y_man = pa.get("peak1yMan")
            delta_eok = pa.get("latestDeltaEok")
            delta_man = pa.get("latestDeltaMan")

            if _is_finite_number(min1y) and _is_finite_number(peak1y) and min1y > peak1y:
                errors.append(f"{aid}: priceAnalytics.min1yEok({min1y}) > peak1yEok({peak1y})")
            if _is_strict_int(min1y_man) and _is_strict_int(peak1y_man) and min1y_man > peak1y_man:
                errors.append(f"{aid}: priceAnalytics.min1yMan({min1y_man}) > peak1yMan({peak1y_man})")

            # 만원 정수 필드와 억 단위 반올림값 상호 정합성 검증
            if _is_strict_int(peak1y_man) and _is_finite_number(peak1y):
                if round(peak1y_man / 10000.0, 2) != round(float(peak1y), 2):
                    errors.append(f"{aid}: peak1yMan({peak1y_man})과 peak1yEok({peak1y}) 불일치")
            if _is_strict_int(min1y_man) and _is_finite_number(min1y):
                if round(min1y_man / 10000.0, 2) != round(float(min1y), 2):
                    errors.append(f"{aid}: min1yMan({min1y_man})과 min1yEok({min1y}) 불일치")
            if _is_strict_int(delta_man) and _is_finite_number(delta_eok):
                exp_delta = round(delta_man / 10000.0, 2)
                if (0.0 if exp_delta == 0 else exp_delta) != (0.0 if round(float(delta_eok), 2) == 0 else round(float(delta_eok), 2)):
                    errors.append(f"{aid}: latestDeltaMan({delta_man})과 latestDeltaEok({delta_eok}) 불일치")

            # latest1yEok 범위 및 latest1yAreaM2 면적군 일치 검증
            if _is_finite_number(latest1y):
                if _is_finite_number(min1y) and latest1y < min1y:
                    errors.append(f"{aid}: latest1yEok({latest1y}) < min1yEok({min1y})")
                if _is_finite_number(peak1y) and latest1y > peak1y:
                    errors.append(f"{aid}: latest1yEok({latest1y}) > peak1yEok({peak1y})")
            if _is_finite_number(latest1y_area) and _is_finite_number(pa_area):
                if abs(float(latest1y_area) - float(pa_area)) > AREA_COHORT_TOLERANCE_M2:
                    errors.append(f"{aid}: latest1yAreaM2({latest1y_area})가 analyticsAreaM2({pa_area}) ±3㎡ 범위를 벗어남")

            vs_peak = pa.get("vsPeakPct")
            if _is_finite_number(vs_peak) and vs_peak > 0:
                errors.append(f"{aid}: priceAnalytics.vsPeakPct가 0을 초과 ({vs_peak})")

            is_new_high = pa.get("isNewHigh1y")
            if not isinstance(is_new_high, bool):
                errors.append(f"{aid}: priceAnalytics.isNewHigh1y가 bool이 아님 ({is_new_high!r})")
            elif is_new_high:
                if cnt1y < 2 or not _is_finite_number(peak1y):
                    errors.append(f"{aid}: isNewHigh1y=True이나 거래 수/최고가 조건 미충족")
                if comparable is False:
                    errors.append(f"{aid}: analyticsComparable=False 단지에 isNewHigh1y=True 부여됨")
                if meta.get("usedPreviousReal") is True:
                    errors.append(f"{aid}: 이전 캐시 재사용 단지에 isNewHigh1y=True 부여됨")
                # 만원 정수가 있으면 정수 기준 비교 (반올림 오탐 방지), 없으면 억 기준 비교
                if _is_strict_int(min1y_man) and _is_strict_int(peak1y_man):
                    if peak1y_man <= min1y_man:
                        errors.append(f"{aid}: 동일가 거래에 isNewHigh1y=True 부여됨 (minMan={min1y_man}, peakMan={peak1y_man})")
                elif _is_finite_number(min1y) and _is_finite_number(peak1y) and peak1y <= min1y:
                    errors.append(f"{aid}: 동일가 거래에 isNewHigh1y=True 부여됨 (min={min1y}, peak={peak1y})")
                if _is_finite_number(vs_peak) and vs_peak != 0:
                    errors.append(f"{aid}: isNewHigh1y=True이나 vsPeakPct != 0 ({vs_peak})")

            # 0건 / 1건 / 비교불가 시 수치 모순 차단
            if cnt1y == 0:
                for should_be_null in (
                    "avg1yEok", "min1yEok", "min1yMan", "min1yDate",
                    "peak1yEok", "peak1yMan", "peak1yDate", "peak1yFloor",
                    "latest1yEok", "latest1yDate", "latest1yAreaM2",
                    "vsPeakPct", "latestDeltaEok", "latestDeltaMan", "latestDeltaPct", "priorDealDate",
                ):
                    if pa.get(should_be_null) is not None:
                        errors.append(f"{aid}: dealCount1y=0인데 priceAnalytics.{should_be_null} 존재 ({pa.get(should_be_null)!r})")
                if is_new_high is True:
                    errors.append(f"{aid}: dealCount1y=0인데 isNewHigh1y=True")
                if isinstance(pa.get("monthlyTrend"), list) and len(pa["monthlyTrend"]) > 0:
                    errors.append(f"{aid}: dealCount1y=0인데 monthlyTrend가 비어있지 않음")
            elif cnt1y == 1:
                for should_be_null in ("vsPeakPct", "latestDeltaEok", "latestDeltaMan", "latestDeltaPct", "priorDealDate"):
                    if pa.get(should_be_null) is not None:
                        errors.append(f"{aid}: dealCount1y=1인데 priceAnalytics.{should_be_null} 존재 ({pa.get(should_be_null)!r})")

            if comparable is False:
                if (
                    pa.get("vsPeakPct") is not None
                    or pa.get("latestDeltaEok") is not None
                    or pa.get("latestDeltaMan") is not None
                    or pa.get("isNewHigh1y") is True
                ):
                    errors.append(f"{aid}: 면적/기간 비교 불가(analyticsComparable=False) 단지에 비교 통계 생성됨")

            mt = pa.get("monthlyTrend")
            if not isinstance(mt, list):
                errors.append(f"{aid}: priceAnalytics.monthlyTrend가 배열이 아님")
            else:
                if len(mt) > 12:
                    errors.append(f"{aid}: priceAnalytics.monthlyTrend 길이 초과 ({len(mt)} > 12)")
                prev_ym = ""
                for idx, pt in enumerate(mt):
                    if not isinstance(pt, dict):
                        errors.append(f"{aid}: monthlyTrend[{idx}]가 객체가 아님")
                        continue
                    ym = pt.get("ym")
                    if not isinstance(ym, str) or not YM_PATTERN.match(ym):
                        errors.append(f"{aid}: monthlyTrend[{idx}].ym 형식 오류 ({ym!r})")
                    elif prev_ym and ym <= prev_ym:
                        errors.append(f"{aid}: monthlyTrend 월 중복 또는 역순 ({prev_ym} -> {ym})")
                    else:
                        prev_ym = ym

                    c = pt.get("count")
                    avg_v = pt.get("avgEok")
                    if not _is_strict_int(c) or c < 0:
                        errors.append(f"{aid}: monthlyTrend[{idx}].count 오류 ({c!r})")
                    elif c == 0:
                        if avg_v is not None:
                            errors.append(f"{aid}: monthlyTrend[{idx}] 무거래 월에 avgEok 존재 ({avg_v!r})")
                    else:
                        if not _is_finite_number(avg_v) or avg_v <= 0:
                            errors.append(f"{aid}: monthlyTrend[{idx}].avgEok 오류 ({avg_v!r})")

    # B. 전세 실거래 필드 검증 (선택 필드)
    for jf in ("realJeonseLatestEok", "realJeonseAvgEok", "realJeonseNewAvgEok"):
        if jf in p and p[jf] is not None:
            if not _is_finite_number(p[jf]) or p[jf] <= 0:
                errors.append(f"{aid}: {jf}가 유한 양수가 아님 ({p[jf]!r})")
            else:
                has_molit_rent = True

    if "realJeonseCount" in p and p["realJeonseCount"] is not None:
        if not _is_strict_int(p["realJeonseCount"]) or p["realJeonseCount"] < 0:
            errors.append(f"{aid}: realJeonseCount 타입/범위 오류 ({p['realJeonseCount']!r})")
        elif p["realJeonseCount"] == 0:
            if p.get("realJeonseAvgEok") is not None or p.get("realJeonseNewAvgEok") is not None:
                errors.append(
                    f"{aid}: realJeonseCount=0인데 연간 전세 평균 존재 "
                    f"(avg={p.get('realJeonseAvgEok')!r}, newAvg={p.get('realJeonseNewAvgEok')!r})"
                )

    if "recentJeonseDeals" in p and p["recentJeonseDeals"] is not None:
        _validate_deal_list(aid, "recentJeonseDeals", p["recentJeonseDeals"], 3, errors, ref_date=rent_as_of_date)

    # priceMeta.jeonseAreaM2 및 캐시 타임스탬프 형식 선검사 (TypeError 및 비정상 문자열 차단)
    if "jeonseAreaM2" in meta and meta["jeonseAreaM2"] is not None:
        if not _is_finite_number(meta["jeonseAreaM2"]) or meta["jeonseAreaM2"] <= 0:
            errors.append(f"{aid}: priceMeta.jeonseAreaM2가 유한 양수가 아님 ({meta['jeonseAreaM2']!r})")
    for ts_field in ("askingFetchedAt", "realFetchedAt", "jeonseFetchedAt"):
        if ts_field in meta and meta[ts_field] not in (None, ""):
            if not _is_valid_fetched_timestamp(meta[ts_field]):
                errors.append(f"{aid}: priceMeta.{ts_field} 타임스탬프 형식 오류 ({meta[ts_field]!r})")

    # C. 전세가율 & 출처 동시 존재 및 산식 직접 재검증
    ratio_present = "jeonseRatioPct" in p or "jeonseRatioSource" in p
    if ratio_present:
        ratio = p.get("jeonseRatioPct")
        source = p.get("jeonseRatioSource")
        if source is not None and (not isinstance(source, str) or source not in VALID_JEONSE_RATIO_SOURCES):
            errors.append(f"{aid}: 알 수 없는 jeonseRatioSource ({source!r})")
            source_valid = False
        else:
            source_valid = True

        if ratio is None and source is not None:
            errors.append(f"{aid}: jeonseRatioPct가 null인데 jeonseRatioSource={source!r}")
        if ratio is not None and source is None:
            errors.append(f"{aid}: jeonseRatioPct={ratio}인데 jeonseRatioSource가 null")
        if ratio is not None:
            has_any_ratio = True
            if not _is_finite_number(ratio) or ratio <= 0:
                errors.append(f"{aid}: jeonseRatioPct가 유한 양수가 아님 ({ratio!r})")
            else:
                if ratio > 100.0:
                    warnings.append(f"{aid}: 전세가율 100% 초과 감지 ({ratio}%, source={source})")
                if source_valid and source == "naver_asking":
                    if meta.get("askingAdjusted") is True:
                        errors.append(f"{aid}: 보정 호가(askingAdjusted=True)로 naver_asking 전세가율이 생성됨")
                    if meta.get("usedPreviousAsking") is True and not _is_valid_fetched_timestamp(meta.get("askingFetchedAt")):
                        errors.append(f"{aid}: 기준일 미상/비정상 캐시 호가로 naver_asking 전세가율이 생성됨")
                    lease_v = p.get("leaseMinEok")
                    ask_v = p.get("askingMinEok")
                    if not (_is_finite_number(lease_v) and lease_v > 0 and _is_finite_number(ask_v) and ask_v > 0):
                        errors.append(f"{aid}: naver_asking 전세가율 산출 근거 호가 누락")
                    else:
                        expected = round((lease_v / ask_v) * 100.0, 1)
                        if round(float(ratio), 1) != expected or abs(float(ratio) - expected) > 1e-9:
                            errors.append(f"{aid}: naver_asking 전세가율 불일치 ({ratio} != 기대 {expected})")
                elif source_valid and source == "molit_rent":
                    if meta.get("analyticsComparable") is not True or meta.get("jeonseAreaMatched") is not True:
                        errors.append(f"{aid}: 면적 불일치 상태에서 molit_rent 전세가율이 생성됨")
                    if meta.get("tradeWindowComplete") is False or meta.get("rentWindowComplete") is False:
                        errors.append(f"{aid}: 기간 미완료 상태에서 molit_rent 전세가율이 생성됨")
                    j_area = meta.get("jeonseAreaM2")
                    a_area = meta.get("analyticsAreaM2")
                    if not (_is_finite_number(j_area) and j_area > 0 and _is_finite_number(a_area) and a_area > 0):
                        errors.append(f"{aid}: molit_rent 전세가율에 필수 면적군(analyticsAreaM2/jeonseAreaM2) 누락")
                    elif abs(float(j_area) - float(a_area)) > AREA_COHORT_TOLERANCE_M2:
                        errors.append(f"{aid}: 매매({a_area}㎡)·전세({j_area}㎡) 면적군 불일치 molit_rent 전세가율")
                    if as_of_date is None or rent_as_of_date is None or as_of_date != rent_as_of_date:
                        errors.append(
                            f"{aid}: 매매·전세 기준일 누락 또는 불일치 상태에서 molit_rent 전세가율 생성됨 "
                            f"(analyticsAsOf={meta.get('analyticsAsOf')!r}, rentAsOf={meta.get('rentAsOf')!r})"
                        )
                    j_avg = p.get("realJeonseAvgEok")
                    s_avg = (pa_obj or {}).get("avg1yEok")
                    if not (_is_finite_number(j_avg) and j_avg > 0 and _is_finite_number(s_avg) and s_avg > 0):
                        errors.append(f"{aid}: molit_rent 전세가율 산출 근거 평균 누락")
                    else:
                        expected = round((j_avg / s_avg) * 100.0, 1)
                        if round(float(ratio), 1) != expected or abs(float(ratio) - expected) > 1e-9:
                            errors.append(f"{aid}: molit_rent 전세가율 불일치 ({ratio} != 기대 {expected})")

    return has_analytics_1y, has_molit_rent, has_any_ratio


def validate_all(
    base_dir: Path = BASE_DIR,
    prices_path: Path | None = None,
    html_path: Path | None = None,
) -> None:
    prices_file = prices_path or (base_dir / "prices.json")
    html_file = html_path or (base_dir / "index.html")

    errors: list[str] = []
    warnings: list[str] = []

    # 1. 파일 존재 및 JSON 파싱 검사
    try:
        prices_payload = json.loads(prices_file.read_text(encoding="utf-8"))
    except Exception as e:
        raise SystemExit(f"[실패] prices.json 파싱 실패: {e}")

    static_apts = json.loads((base_dir / "data/static_apartments.json").read_text(encoding="utf-8"))
    shuttle_routes = json.loads((base_dir / "data/shuttle_routes.json").read_text(encoding="utf-8"))
    areas = json.loads((base_dir / "data/areas.json").read_text(encoding="utf-8"))
    html_text = html_file.read_text(encoding="utf-8")

    # 2. 마커 정확히 1쌍 검증 및 내장 JSON == prices.json 완전 일치 검사
    start_cnt = html_text.count(PRICES_START_MARKER)
    end_cnt = html_text.count(PRICES_END_MARKER)
    if start_cnt != 1 or end_cnt != 1:
        errors.append(f"가격 주입 마커 개수 오류: START={start_cnt}, END={end_cnt}")
    else:
        try:
            embedded = extract_embedded_prices(html_text)
            if embedded != prices_payload:
                # 불일치 단지 수 상세 보고
                e_apts = embedded.get("apartments", {})
                p_apts = prices_payload.get("apartments", {})
                diff_ids = [
                    k for k in set(e_apts) | set(p_apts) if e_apts.get(k) != p_apts.get(k)
                ]
                errors.append(
                    f"HTML 내장본과 prices.json 불일치 ({len(diff_ids)}개 단지: {', '.join(sorted(diff_ids)[:10])})"
                )
        except Exception as e:
            errors.append(f"HTML 내장 JSON 추출 실패: {e}")

    # 3. 정적 단지 ID 집합 ↔ prices.json ID 집합 일치 및 중복 검사
    static_ids = [a["id"] for a in static_apts]
    if len(static_ids) != len(set(static_ids)):
        errors.append("data/static_apartments.json에 중복 단지 ID 존재")

    price_apts = prices_payload.get("apartments")
    if not isinstance(price_apts, dict):
        errors.append("prices.json의 apartments 필드가 객체가 아님")
        price_apts = {}

    static_id_set = set(static_ids)
    price_id_set = set(price_apts.keys())
    missing_in_prices = sorted(static_id_set - price_id_set)
    extra_in_prices = sorted(price_id_set - static_id_set)
    if missing_in_prices:
        errors.append(f"prices.json 누락 단지: {missing_in_prices[:10]} (총 {len(missing_in_prices)}개)")
    if extra_in_prices:
        errors.append(f"prices.json 미등록 단지: {extra_in_prices[:10]} (총 {len(extra_in_prices)}개)")

    # 4. 노선 및 생활권 참조 무결성 검사
    route_ids = {r["id"] for r in shuttle_routes}
    area_ids = {a["id"] for a in areas}
    for a in static_apts:
        if a.get("routeId") and a["routeId"] not in route_ids:
            errors.append(f"존재하지 않는 노선 참조: {a['id']} -> {a['routeId']}")
        if a.get("primaryArea") not in area_ids:
            errors.append(f"미분류 또는 잘못된 primaryArea: {a['id']} -> {a.get('primaryArea')}")
        for sec in a.get("secondaryAreas") or []:
            if sec not in area_ids:
                errors.append(f"잘못된 secondaryArea: {a['id']} -> {sec}")

    # 5. 노선 정류장 및 정규/교대 배차 구조 검사
    total_stops = sum(len(r.get("stops") or []) for r in shuttle_routes)
    if len(shuttle_routes) < 18 or total_stops < 106:
        errors.append(f"노선/정류장 수 축소 감지: routes={len(shuttle_routes)}, stops={total_stops}")
    for r in shuttle_routes:
        if "regularDepartures" not in r or "shiftDepartures" not in r:
            errors.append(f"노선 배차 구조화 필드 누락: {r['id']}")

    # 6. 가격 결측·수집률 및 고도화 분석·전세 실거래 검증
    static_by_id = {a["id"]: a for a in static_apts}
    real_present = 0
    ask_present = 0
    analytics_1y_present = 0
    molit_rent_present = 0
    jeonse_ratio_present = 0
    for aid, p in price_apts.items():
        has_real = p.get("realPriceAvgEok") is not None or p.get("realPriceLatestEok") is not None
        has_ask = p.get("askingMinEok") is not None
        if has_real:
            real_present += 1
        if has_ask:
            ask_present += 1
        if not has_real and not has_ask and p.get("priceNum") not in (None, 0, 0.0):
            errors.append(f"가격 결측 단지에 임의 대체 priceNum 잔존: {aid} -> {p.get('priceNum')}")

        has_a1y, has_mr, has_jr = _validate_item_analytics_and_rent(
            aid, p, static_by_id.get(aid), errors, warnings
        )
        if has_a1y:
            analytics_1y_present += 1
        if has_mr:
            molit_rent_present += 1
        if has_jr:
            jeonse_ratio_present += 1

    total_n = max(len(static_apts), 1)
    if real_present / total_n < 0.85:
        errors.append(f"실거래 수집 성공률 급락: {real_present}/{total_n} ({real_present/total_n:.1%})")
    if ask_present / total_n < 0.85:
        warnings.append(f"네이버 호가 수집 성공률 저하: {ask_present}/{total_n} ({ask_present/total_n:.1%})")

    # 6-b. 신규 수집 성공률 검사 (전면 장애 시 이전 캐시 재사용만으로 CI 통과 방지)
    cstats = prices_payload.get("collectionStats")
    if isinstance(cstats, dict):
        fresh_real = int(cstats.get("freshRealCount", 0))
        fresh_ask = int(cstats.get("freshAskingCount", 0))
        if fresh_real == 0 and fresh_ask == 0:
            errors.append("실거래·네이버 호가 신규 수집이 전면 실패했습니다 (전량 캐시 재사용 배포 차단).")
        elif fresh_real / total_n < 0.5:
            warnings.append(f"신규 실거래 수집률 저하: {fresh_real}/{total_n}")
        if "freshJeonseCount" in cstats:
            fresh_j = int(cstats.get("freshJeonseCount", 0))
            prev_j = int(cstats.get("usedPrevJeonseCount", 0))
            if fresh_j == 0 and prev_j == 0:
                warnings.append("국토부 전세 실거래 신규 수집 0건 (rt.molit.go.kr 연결/차단 상태 점검 필요)")

    # 6-c. HTML 번들 크기 점검 (권장 예산 1MiB)
    html_bytes = len(html_text.encode("utf-8"))
    if html_bytes > 1024 * 1024:
        warnings.append(f"index.html 크기 1MiB 초과: {html_bytes:,} bytes")

    # 7. 리포트 출력
    for w in warnings:
        print(f"[경고] {w}")
    if errors:
        for err in errors:
            print(f"[실패] {err}", file=sys.stderr)
        raise SystemExit(1)

    print(
        f"[통과] 무결성 검증 완료: 단지 {len(static_apts)}개 · 노선 {len(shuttle_routes)}개 · "
        f"정류장 {total_stops}개 · 실거래 {real_present}/{len(static_apts)} · "
        f"1년분석 {analytics_1y_present}/{len(static_apts)} · 전세실거래 {molit_rent_present}/{len(static_apts)} · "
        f"전세가율 {jeonse_ratio_present}/{len(static_apts)} · 호가 {ask_present}/{len(static_apts)} · "
        f"HTML {html_bytes:,}B · 불일치 0건 (updatedAt={prices_payload.get('updatedAt')})"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="H3 아파트 데이터·HTML 무결성 검증")
    parser.add_argument("--prices", default="prices.json")
    parser.add_argument("--html", default="index.html")
    args = parser.parse_args()
    validate_all(
        base_dir=BASE_DIR,
        prices_path=BASE_DIR / args.prices,
        html_path=BASE_DIR / args.html,
    )


if __name__ == "__main__":
    main()
