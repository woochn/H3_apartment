#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
단일 배포 HTML 조립기 (build_html.py)
- 외부 번들러/패키지 없이 Python 3 표준 라이브러리만으로 동작
- data/*.json + src/styles/*.css + src/js/*.js + prices.json -> 단일 index.html 생성
- update_prices.py의 /* __PRICES_DATA_START__ */ ~ /* __PRICES_DATA_END__ */ 계약 100% 호환
"""

from __future__ import annotations

import argparse
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Dict, List

BASE_DIR = Path(__file__).resolve().parent

PRICES_START_MARKER = "/* __PRICES_DATA_START__ */"
PRICES_END_MARKER = "/* __PRICES_DATA_END__ */"
PRICES_BLOCK_PATTERN = re.compile(
    r"(/\* __PRICES_DATA_START__ \*/)(.*?)(/\* __PRICES_DATA_END__ \*/)",
    flags=re.DOTALL,
)

STYLE_FILES = [
    "src/styles/tokens.css",
    "src/styles/layout.css",
    "src/styles/components.css",
    "src/styles/mobile.css",
]

JS_FILES = [
    "src/js/storage.js",
    "src/js/store.js",
    "src/js/commute.js",
    "src/js/finance.js",
    "src/js/search.js",
    "src/js/selectors.js",
    "src/js/map.js",
    "src/js/views.js",
    "src/js/modals.js",
    "src/js/app.js",
]


def serialize_js_json(payload: Any) -> str:
    """HTML <script> 컨텍스트 안전 JSON 직렬화 (결정적 출력 보장)."""
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return (
        raw.replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def extract_embedded_prices(html_text: str) -> Dict[str, Any]:
    """HTML 내 EMBEDDED_PRICES_DATA JSON을 추출해 파싱."""
    start_cnt = html_text.count(PRICES_START_MARKER)
    end_cnt = html_text.count(PRICES_END_MARKER)
    if start_cnt != 1 or end_cnt != 1:
        raise RuntimeError(
            f"가격 주입 마커는 정확히 1쌍이어야 합니다 (START={start_cnt}, END={end_cnt})."
        )
    m = PRICES_BLOCK_PATTERN.search(html_text)
    if not m:
        raise RuntimeError("가격 주입 영역 패턴을 찾지 못했습니다.")
    inner = m.group(2).strip()
    assign_m = re.match(
        r"^const\s+EMBEDDED_PRICES_DATA\s*=\s*(\{.*\})\s*;?$",
        inner,
        flags=re.DOTALL,
    )
    if not assign_m:
        raise RuntimeError("EMBEDDED_PRICES_DATA 선언 형식이 올바르지 않습니다.")
    return json.loads(assign_m.group(1))


def atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(content)
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def inject_prices_into_html(payload: Dict[str, Any], html_path: str | Path = "index.html") -> bool:
    """완성된 HTML의 __PRICES_DATA_START__~END 영역에 가격 스냅샷을 안전하게 주입하고 검증."""
    path = Path(html_path)
    if not path.exists():
        raise FileNotFoundError(f"대상 HTML 파일이 없습니다: {path}")

    content = path.read_text(encoding="utf-8")
    start_cnt = content.count(PRICES_START_MARKER)
    end_cnt = content.count(PRICES_END_MARKER)
    if start_cnt != 1 or end_cnt != 1:
        raise RuntimeError(
            f"가격 주입 영역은 정확히 1쌍이어야 합니다 (START={start_cnt}, END={end_cnt})."
        )

    json_str = serialize_js_json(payload)
    new_content, count = PRICES_BLOCK_PATTERN.subn(
        lambda m: f"{m.group(1)}\n    const EMBEDDED_PRICES_DATA = {json_str};\n    {m.group(3)}",
        content,
    )
    if count != 1:
        raise RuntimeError(f"가격 주입 교체 횟수가 1이 아닙니다: {count}")

    # 쓰기 전 객체 동일성 검증
    parsed_back = extract_embedded_prices(new_content)
    if parsed_back != payload:
        raise RuntimeError("주입된 EMBEDDED_PRICES_DATA와 원본 payload가 일치하지 않습니다.")

    atomic_write_text(path, new_content)
    return True


def _load_json(rel_path: str, base_dir: Path) -> Any:
    full = base_dir / rel_path
    if not full.exists():
        raise FileNotFoundError(f"필수 데이터 파일 누락: {full}")
    return json.loads(full.read_text(encoding="utf-8"))


def _prepare_ui_apartments(static_apts: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """UI 번들에는 수집 내부 코드(molit_code/led)를 제외하고 표시·검증에 필요한 필드만 포함."""
    ui_list: List[Dict[str, Any]] = []
    seen_ids = set()
    for apt in static_apts:
        aid = apt["id"]
        if aid in seen_ids:
            raise ValueError(f"중복 아파트 ID 감지: {aid}")
        seen_ids.add(aid)
        collector = apt.get("collector") or {}
        ui_item = {
            "id": aid,
            "name": apt["name"],
            "dong": apt["dong"],
            "primaryArea": apt["primaryArea"],
            "secondaryAreas": apt.get("secondaryAreas") or [],
            "aliases": apt.get("aliases") or [],
            "naverHscpNo": apt.get("naverHscpNo") or "",
            "lat": float(apt["lat"]),
            "lng": float(apt["lng"]),
            "sizeGroup": str(apt.get("sizeGroup") or ""),
            "sizeText": apt.get("sizeText") or "",
            "pyeongGroups": apt.get("pyeongGroups") or [],
            "exclusiveAreasM2": apt.get("exclusiveAreasM2") or [],
            "areaMin": collector.get("area_min"),
            "areaMax": collector.get("area_max"),
            "year": apt.get("year"),
            "households": apt.get("households"),
            "parking": apt.get("parking"),
            "routeId": apt.get("routeId") or "",
            "stopName": apt.get("stopName") or "",
            "walkMin": apt.get("walkMin"),
            "walkDist": apt.get("walkDist"),
            "subwayText": apt.get("subwayText") or "",
            "comment": apt.get("comment") or "",
        }
        ui_list.append(ui_item)
    return ui_list


def build_html(
    base_dir: Path = BASE_DIR,
    prices_path: Path | None = None,
    output_path: Path | None = None,
) -> str:
    prices_file = prices_path or (base_dir / "prices.json")
    out_file = output_path or (base_dir / "index.html")
    template_file = base_dir / "src/index.template.html"

    template = template_file.read_text(encoding="utf-8")

    # 1. CSS 결합
    css_parts = []
    for rel in STYLE_FILES:
        p = base_dir / rel
        css_parts.append(f"/* === {rel} === */\n" + p.read_text(encoding="utf-8"))
    app_css = "\n\n".join(css_parts)

    # 2. 정적 데이터 로드 및 참조 검증
    landmarks = _load_json("data/landmarks.json", base_dir)
    areas = _load_json("data/areas.json", base_dir)
    shuttle_routes = _load_json("data/shuttle_routes.json", base_dir)
    static_apts_raw = _load_json("data/static_apartments.json", base_dir)
    prices_payload = json.loads(prices_file.read_text(encoding="utf-8"))

    area_ids = {a["id"] for a in areas}
    route_ids = {r["id"] for r in shuttle_routes}
    ui_apts = _prepare_ui_apartments(static_apts_raw)

    for apt in ui_apts:
        if apt["primaryArea"] not in area_ids:
            raise ValueError(f"알 수 없는 primaryArea: {apt['id']} -> {apt['primaryArea']}")
        for sec in apt["secondaryAreas"]:
            if sec not in area_ids:
                raise ValueError(f"알 수 없는 secondaryArea: {apt['id']} -> {sec}")
        if apt["routeId"] and apt["routeId"] not in route_ids:
            raise ValueError(f"존재하지 않는 routeId: {apt['id']} -> {apt['routeId']}")

    static_js = "\n".join(
        [
            f"    const H3_CAMPUS = {serialize_js_json(landmarks['h3Campus'])};",
            f"    const H1_CAMPUS = {serialize_js_json(landmarks['h1Campus'])};",
            f"    const SUBWAY_STATIONS = {serialize_js_json(landmarks['subwayStations'])};",
            f"    const LIVING_AREAS = {serialize_js_json(areas)};",
            f"    const SHUTTLE_ROUTES = {serialize_js_json(shuttle_routes)};",
            f"    const STATIC_APARTMENTS = {serialize_js_json(ui_apts)};",
        ]
    )

    prices_block = (
        f"    {PRICES_START_MARKER}\n"
        f"    const EMBEDDED_PRICES_DATA = {serialize_js_json(prices_payload)};\n"
        f"    {PRICES_END_MARKER}"
    )

    # 3. JS 결합
    js_parts = []
    for rel in JS_FILES:
        p = base_dir / rel
        js_parts.append(f"// === {rel} ===\n" + p.read_text(encoding="utf-8"))
    app_js = "\n\n".join(js_parts)

    # 4. 템플릿 치환 (정확히 1회씩 치환 보장)
    replacements = {
        "/* __APP_CSS__ */": app_css,
        "/* __STATIC_DATA__ */": static_js,
        "/* __PRICES_BLOCK__ */": prices_block,
        "/* __APP_JS__ */": app_js,
    }
    html = template
    for placeholder, value in replacements.items():
        cnt = html.count(placeholder)
        if cnt != 1:
            raise RuntimeError(f"템플릿 플레이스홀더 '{placeholder}' 개수 오류: {cnt} (기대값 1)")
        html = html.replace(placeholder, value, 1)

    # 5. 최종 무결성 검증
    embedded = extract_embedded_prices(html)
    if embedded != prices_payload:
        raise RuntimeError("조립된 HTML의 EMBEDDED_PRICES_DATA와 prices.json이 불일치합니다.")

    atomic_write_text(out_file, html)
    return html


def main() -> None:
    parser = argparse.ArgumentParser(description="단일 index.html 조립 스크립트")
    parser.add_argument("--prices", default="prices.json", help="입력 prices.json 경로")
    parser.add_argument("--output", default="index.html", help="출력 HTML 경로")
    args = parser.parse_args()

    html = build_html(
        base_dir=BASE_DIR,
        prices_path=BASE_DIR / args.prices,
        output_path=BASE_DIR / args.output,
    )
    print(f"[완료] '{args.output}' 빌드 및 무결성 검증 완료 ({len(html.encode('utf-8')):,} bytes)")


if __name__ == "__main__":
    main()
