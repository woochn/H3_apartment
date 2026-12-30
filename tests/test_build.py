#!/usr/bin/env python3
import json
import tempfile
import unittest
from pathlib import Path

from build_html import (
    BASE_DIR,
    PRICES_END_MARKER,
    PRICES_START_MARKER,
    build_html,
    extract_embedded_prices,
    inject_prices_into_html,
)


class TestBuildAndInjection(unittest.TestCase):
    def test_deterministic_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            out1 = Path(tmp) / "index1.html"
            out2 = Path(tmp) / "index2.html"
            h1 = build_html(BASE_DIR, BASE_DIR / "prices.json", out1)
            h2 = build_html(BASE_DIR, BASE_DIR / "prices.json", out2)
            self.assertEqual(h1, h2)
            self.assertEqual(h1.count(PRICES_START_MARKER), 1)
            self.assertEqual(h1.count(PRICES_END_MARKER), 1)
            self.assertNotIn("cdn.tailwindcss.com", h1)

    def test_inject_prices_roundtrip_and_marker_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "index.html"
            build_html(BASE_DIR, BASE_DIR / "prices.json", out)
            payload = json.loads((BASE_DIR / "prices.json").read_text(encoding="utf-8"))
            payload["updatedAt"] = "2026-12-27 12:34"
            ok = inject_prices_into_html(payload, out)
            self.assertTrue(ok)
            extracted = extract_embedded_prices(out.read_text(encoding="utf-8"))
            self.assertEqual(extracted, payload)

            # Duplicate markers must raise RuntimeError
            broken = out.read_text(encoding="utf-8") + f"\n{PRICES_START_MARKER}\n{PRICES_END_MARKER}\n"
            out.write_text(broken, encoding="utf-8")
            with self.assertRaises(RuntimeError):
                inject_prices_into_html(payload, out)

            # Missing markers must raise RuntimeError
            out.write_text("<html><body>no markers</body></html>", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                inject_prices_into_html(payload, out)

    def test_inject_preserves_price_analytics_and_jeonse_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "index.html"
            build_html(BASE_DIR, BASE_DIR / "prices.json", out)
            payload = json.loads((BASE_DIR / "prices.json").read_text(encoding="utf-8"))
            apt1 = payload["apartments"]["apt1"]
            apt1["priceAnalytics"] = {
                "windowMonths": 12,
                "analyticsComparable": True,
                "analyticsAreaM2": 59.0,
                "dealCount1y": 14,
                "latest1yEok": 5.0,
                "latest1yDate": "2026.10.30",
                "latest1yAreaM2": 59.9,
                "avg1yEok": 4.72,
                "min1yEok": 3.9,
                "min1yMan": 39000,
                "min1yDate": "2026.09.03",
                "peak1yEok": 5.4,
                "peak1yMan": 54000,
                "peak1yDate": "2026.10.19",
                "peak1yFloor": "14",
                "vsPeakPct": -7.4,
                "isNewHigh1y": False,
                "latestDeltaEok": -0.4,
                "latestDeltaMan": -4000,
                "latestDeltaPct": -7.4,
                "priorDealDate": "2026.10.19",
                "monthlyTrend": [
                    {"ym": "2026.09", "avgEok": 4.24, "count": 3},
                    {"ym": "2026.10", "avgEok": 5.2, "count": 2},
                ],
            }
            apt1["realJeonseLatestEok"] = 3.8
            apt1["realJeonseLatestText"] = "3.8억 (26.10.14 · 7층 · 신규)"
            apt1["realJeonseAvgEok"] = 3.45
            apt1["realJeonseNewAvgEok"] = 3.65
            apt1["realJeonseCount"] = 17
            apt1["recentJeonseDeals"] = [
                {
                    "date": "2026.10.14",
                    "priceEok": 3.8,
                    "priceText": "3.8억",
                    "areaM2": 59.9,
                    "floor": "7",
                    "contractType": "신규",
                    "renewalRightUsed": False,
                }
            ]
            apt1["jeonseRatioPct"] = 73.1
            apt1["jeonseRatioSource"] = "molit_rent"

            ok = inject_prices_into_html(payload, out)
            self.assertTrue(ok)
            extracted = extract_embedded_prices(out.read_text(encoding="utf-8"))
            self.assertEqual(extracted["apartments"]["apt1"]["priceAnalytics"], apt1["priceAnalytics"])
            self.assertEqual(extracted["apartments"]["apt1"]["jeonseRatioPct"], 73.1)
            self.assertEqual(extracted["apartments"]["apt1"]["jeonseRatioSource"], "molit_rent")


if __name__ == "__main__":
    unittest.main()
