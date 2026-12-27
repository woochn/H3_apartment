#!/usr/bin/env python3
import json
import unittest

import update_prices
from build_html import BASE_DIR, extract_embedded_prices
from validate_snapshot import validate_all


class TestSnapshotIntegrity(unittest.TestCase):
    def test_validate_all_passes(self):
        validate_all(BASE_DIR, BASE_DIR / "prices.json", BASE_DIR / "index.html")

    def test_static_data_single_source_matches_collector(self):
        static_apts = json.loads((BASE_DIR / "data/static_apartments.json").read_text(encoding="utf-8"))
        routes = json.loads((BASE_DIR / "data/shuttle_routes.json").read_text(encoding="utf-8"))
        self.assertEqual(len(static_apts), 158)
        self.assertEqual(len(update_prices.APARTMENT_TARGETS), 158)
        self.assertEqual(len(routes), 18)
        self.assertEqual(sum(len(r["stops"]) for r in routes), 106)

    def test_embedded_matches_prices_json_exactly(self):
        prices_payload = json.loads((BASE_DIR / "prices.json").read_text(encoding="utf-8"))
        embedded = extract_embedded_prices((BASE_DIR / "index.html").read_text(encoding="utf-8"))
        self.assertEqual(embedded, prices_payload)

    def test_missing_price_complexes_not_5_5_fallback(self):
        prices_payload = json.loads((BASE_DIR / "prices.json").read_text(encoding="utf-8"))
        for aid in ("apt59", "apt82"):
            info = prices_payload["apartments"][aid]
            if info.get("realPriceAvgEok") is None and info.get("askingMinEok") is None:
                self.assertIn(info.get("priceNum"), (None, 0, 0.0))

    def test_no_auto_rebase_in_update_prices(self):
        src = (BASE_DIR / "update_prices.py").read_text(encoding="utf-8")
        self.assertNotIn('"--rebase"', src)
        self.assertNotIn('"-X"', src)

    def test_total_collection_outage_blocked_by_validator(self):
        import tempfile
        from pathlib import Path
        from build_html import build_html

        with tempfile.TemporaryDirectory() as tmp:
            p = json.loads((BASE_DIR / "prices.json").read_text(encoding="utf-8"))
            p["collectionStats"] = {
                "totalCount": 158,
                "freshRealCount": 0,
                "freshAskingCount": 0,
                "usedPrevRealCount": 156,
                "usedPrevAskingCount": 156,
            }
            p_path = Path(tmp) / "prices.json"
            h_path = Path(tmp) / "index.html"
            p_path.write_text(json.dumps(p, ensure_ascii=False), encoding="utf-8")
            build_html(BASE_DIR, p_path, h_path)
            with self.assertRaises(SystemExit):
                validate_all(BASE_DIR, p_path, h_path)


if __name__ == "__main__":
    unittest.main()
