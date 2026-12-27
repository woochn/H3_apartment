#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
스냅샷·정적 데이터·HTML 무결성 통합 검증기 (validate_snapshot.py)
- GitHub Actions 배포 직전 및 로컬 개발 후 회귀 검증용
- 불일치/누락 감지 시 0이 아닌 종료 코드로 즉시 중단
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from build_html import (
    BASE_DIR,
    PRICES_END_MARKER,
    PRICES_START_MARKER,
    extract_embedded_prices,
)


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

    # 6. 가격 결측·수집률 검증
    real_present = 0
    ask_present = 0
    for aid, p in price_apts.items():
        has_real = p.get("realPriceAvgEok") is not None or p.get("realPriceLatestEok") is not None
        has_ask = p.get("askingMinEok") is not None
        if has_real:
            real_present += 1
        if has_ask:
            ask_present += 1
        if not has_real and not has_ask and p.get("priceNum") not in (None, 0, 0.0):
            errors.append(f"가격 결측 단지에 임의 대체 priceNum 잔존: {aid} -> {p.get('priceNum')}")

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

    # 7. 리포트 출력
    for w in warnings:
        print(f"[경고] {w}")
    if errors:
        for err in errors:
            print(f"[실패] {err}", file=sys.stderr)
        raise SystemExit(1)

    print(
        f"[통과] 무결성 검증 완료: 단지 {len(static_apts)}개 · 노선 {len(shuttle_routes)}개 · "
        f"정류장 {total_stops}개 · 실거래 {real_present}/{len(static_apts)} · 호가 {ask_present}/{len(static_apts)} · "
        f"HTML↔JSON 불일치 0건 (updatedAt={prices_payload.get('updatedAt')})"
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
