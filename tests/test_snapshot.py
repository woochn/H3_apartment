#!/usr/bin/env python3
import datetime
import json
import tempfile
import unittest
from pathlib import Path

import update_prices
from build_html import BASE_DIR, build_html, extract_embedded_prices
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
        self.assertTrue(all(len(t["exclusive_areas_m2"]) > 0 for t in update_prices.APARTMENT_TARGETS))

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

    def test_validator_rejects_invalid_analytics_and_jeonse_ratio(self):
        base_payload = json.loads((BASE_DIR / "prices.json").read_text(encoding="utf-8"))
        bad_cases = [
            # 1. isNewHigh1y=True on analyticsComparable=False
            lambda apt: apt.update({
                "priceAnalytics": {
                    "windowMonths": 12,
                    "analyticsComparable": False,
                    "analyticsAreaM2": None,
                    "dealCount1y": 3,
                    "avg1yEok": 5.0,
                    "min1yEok": 4.8,
                    "peak1yEok": 5.2,
                    "vsPeakPct": 0.0,
                    "isNewHigh1y": True,
                    "latestDeltaEok": 0.2,
                    "monthlyTrend": [],
                }
            }),
            # 2. isNewHigh1y=True on flat tie (min == peak)
            lambda apt: apt.update({
                "priceAnalytics": {
                    "windowMonths": 12,
                    "analyticsComparable": True,
                    "analyticsAreaM2": 59.0,
                    "dealCount1y": 2,
                    "avg1yEok": 5.0,
                    "min1yEok": 5.0,
                    "peak1yEok": 5.0,
                    "vsPeakPct": 0.0,
                    "isNewHigh1y": True,
                    "latestDeltaEok": 0.0,
                    "monthlyTrend": [{"ym": "2026.10", "avgEok": 5.0, "count": 2}],
                }
            }),
            # 3. Unsorted monthlyTrend
            lambda apt: apt.update({
                "priceAnalytics": {
                    "windowMonths": 12,
                    "analyticsComparable": True,
                    "analyticsAreaM2": 59.0,
                    "dealCount1y": 2,
                    "avg1yEok": 5.0,
                    "min1yEok": 4.9,
                    "peak1yEok": 5.1,
                    "vsPeakPct": 0.0,
                    "isNewHigh1y": False,
                    "latestDeltaEok": 0.2,
                    "monthlyTrend": [
                        {"ym": "2026.11", "avgEok": 5.1, "count": 1},
                        {"ym": "2026.10", "avgEok": 4.9, "count": 1},
                    ],
                }
            }),
            # 4. jeonseRatioPct without source
            lambda apt: apt.update({
                "jeonseRatioPct": 65.0,
                "jeonseRatioSource": None,
            }),
            # 5. naver_asking ratio on askingAdjusted=True
            lambda apt: apt.update({
                "jeonseRatioPct": 61.2,
                "jeonseRatioSource": "naver_asking",
                "priceMeta": {**(apt.get("priceMeta") or {}), "askingAdjusted": True},
            }),
            # 6. molit_rent ratio on jeonseAreaMatched=False
            lambda apt: apt.update({
                "jeonseRatioPct": 64.0,
                "jeonseRatioSource": "molit_rent",
                "priceMeta": {**(apt.get("priceMeta") or {}), "jeonseAreaMatched": False},
            }),
            # 7. Impossible calendar date (2026.02.31)
            lambda apt: apt.update({
                "priceAnalytics": {
                    **(apt.get("priceAnalytics") or {}),
                    "peak1yDate": "2026.02.31",
                }
            }),
            # 8. Invalid windowMonths != 12
            lambda apt: apt.update({
                "priceAnalytics": {
                    **(apt.get("priceAnalytics") or {}),
                    "windowMonths": 5,
                }
            }),
            # 9. dealCount1y=0 with non-null avg/peak
            lambda apt: apt.update({
                "priceAnalytics": {
                    "windowMonths": 12,
                    "analyticsComparable": False,
                    "analyticsAreaM2": None,
                    "dealCount1y": 0,
                    "avg1yEok": 4.5,
                    "min1yEok": None,
                    "peak1yEok": 5.0,
                    "vsPeakPct": None,
                    "isNewHigh1y": False,
                    "latestDeltaEok": None,
                    "monthlyTrend": [],
                },
                "priceMeta": {**(apt.get("priceMeta") or {}), "analyticsComparable": False, "analyticsAreaM2": None},
            }),
            # 10. Unhashable jeonseRatioSource=[] must report error cleanly without TypeError
            lambda apt: apt.update({
                "jeonseRatioPct": 65.0,
                "jeonseRatioSource": [],
            }),
            # 11. Tampered jeonseRatioPct mismatching formula
            lambda apt: apt.update({
                "realJeonseAvgEok": 3.5,
                "jeonseRatioPct": 1.2,
                "jeonseRatioSource": "molit_rent",
                "priceAnalytics": {
                    "windowMonths": 12,
                    "analyticsComparable": True,
                    "analyticsAreaM2": 59.0,
                    "dealCount1y": 5,
                    "avg1yEok": 5.0,
                    "min1yEok": 4.5,
                    "peak1yEok": 5.5,
                    "vsPeakPct": -5.0,
                    "isNewHigh1y": False,
                    "latestDeltaEok": -0.1,
                    "monthlyTrend": [{"ym": "2026.10", "avgEok": 5.0, "count": 5}],
                },
                "priceMeta": {
                    **(apt.get("priceMeta") or {}),
                    "analyticsComparable": True,
                    "analyticsAreaM2": 59.0,
                    "jeonseAreaMatched": True,
                    "jeonseAreaM2": 59.0,
                    "tradeWindowComplete": True,
                    "rentWindowComplete": True,
                },
            }),
            # 12. realJeonseCount=0 with stale avg populated
            lambda apt: apt.update({
                "realJeonseCount": 0,
                "realJeonseAvgEok": 3.1,
            }),
            # 13. recentJeonseDeals > 3 items
            lambda apt: apt.update({
                "recentJeonseDeals": [
                    {"date": "2026.10.10", "priceEok": 3.0},
                    {"date": "2026.10.09", "priceEok": 3.0},
                    {"date": "2026.10.08", "priceEok": 3.0},
                    {"date": "2026.10.07", "priceEok": 3.0},
                ],
            }),
            # 14. recentDeals containing null element
            lambda apt: apt.update({"recentDeals": [None]}),
            # 15. analyticsAreaM2 deviating outside exclusiveAreasM2 ±3m2
            lambda apt: apt.update({
                "priceAnalytics": {
                    "windowMonths": 12,
                    "analyticsComparable": True,
                    "analyticsAreaM2": 150.0,
                    "dealCount1y": 2,
                    "avg1yEok": 9.0,
                    "min1yEok": 8.5,
                    "peak1yEok": 9.5,
                    "vsPeakPct": 0.0,
                    "isNewHigh1y": False,
                    "latestDeltaEok": 1.0,
                    "monthlyTrend": [{"ym": "2026.10", "avgEok": 9.0, "count": 2}],
                },
                "priceMeta": {**(apt.get("priceMeta") or {}), "analyticsComparable": True, "analyticsAreaM2": 150.0},
            }),
            # 16. rentWindowComplete=False with molit_rent ratio
            lambda apt: apt.update({
                "realJeonseAvgEok": 3.5,
                "jeonseRatioPct": 70.0,
                "jeonseRatioSource": "molit_rent",
                "priceAnalytics": {
                    "windowMonths": 12,
                    "analyticsComparable": True,
                    "analyticsAreaM2": 59.0,
                    "dealCount1y": 5,
                    "avg1yEok": 5.0,
                    "min1yEok": 4.5,
                    "peak1yEok": 5.5,
                    "vsPeakPct": -5.0,
                    "isNewHigh1y": False,
                    "latestDeltaEok": -0.1,
                    "monthlyTrend": [{"ym": "2026.10", "avgEok": 5.0, "count": 5}],
                },
                "priceMeta": {
                    **(apt.get("priceMeta") or {}),
                    "analyticsComparable": True,
                    "analyticsAreaM2": 59.0,
                    "jeonseAreaMatched": True,
                    "jeonseAreaM2": 59.0,
                    "tradeWindowComplete": True,
                    "rentWindowComplete": False,
                },
            }),
        ]

        for idx, mutate in enumerate(bad_cases):
            with self.subTest(case=idx):
                with tempfile.TemporaryDirectory() as tmp:
                    p = json.loads(json.dumps(base_payload))
                    mutate(p["apartments"]["apt1"])
                    p_path = Path(tmp) / "prices.json"
                    h_path = Path(tmp) / "index.html"
                    p_path.write_text(json.dumps(p, ensure_ascii=False), encoding="utf-8")
                    build_html(BASE_DIR, p_path, h_path)
                    with self.assertRaises(SystemExit):
                        validate_all(BASE_DIR, p_path, h_path)


class TestPriceAnalyticsAndRentLogic(unittest.TestCase):
    def test_rolling_365_bounds_and_ymds(self):
        ref = datetime.date(2026, 12, 30)
        start, end = update_prices.get_rolling_365_bounds(ref)
        self.assertEqual(start, datetime.date(2025, 12, 31))
        self.assertEqual(end, ref)
        self.assertEqual((end - start).days + 1, 365)

        ymds = update_prices.get_rolling_deal_ymds(ref)
        self.assertEqual(len(ymds), 13)
        self.assertEqual(ymds[0], "202612")
        self.assertEqual(ymds[-1], "202512")

        years = update_prices.get_rolling_years(ref)
        self.assertEqual(years, ["2026", "2025"])

    def test_mixed_area_cohort_guard_blocks_false_new_high(self):
        ref = datetime.date(2026, 12, 30)
        # apt27-like: 59m2 trades + 1 much pricier 101m2 trade
        deals = [
            {"date": "2026.12.10", "priceEok": 9.8, "rawAmount": "98,000", "areaM2": 101.7, "floor": "15"},
            {"date": "2026.12.01", "priceEok": 5.5, "rawAmount": "55,000", "areaM2": 59.9, "floor": "10"},
            {"date": "2026.11.01", "priceEok": 5.8, "rawAmount": "58,000", "areaM2": 59.9, "floor": "12"},
            {"date": "2026.10.01", "priceEok": 5.4, "rawAmount": "54,000", "areaM2": 59.9, "floor": "7"},
        ]
        pa = update_prices.compute_price_analytics(
            deals, today=ref, deal_area_matched=True, exclusive_areas_m2=[59.0, 101.0],
        )
        # Dominant cohort is 59m2 (3 deals vs 1 deal for 101m2)
        self.assertTrue(pa["analyticsComparable"])
        self.assertEqual(pa["analyticsAreaM2"], 59.0)
        self.assertEqual(pa["dealCount1y"], 3)
        self.assertEqual(pa["peak1yEok"], 5.8)
        self.assertFalse(pa["isNewHigh1y"])
        self.assertAlmostEqual(pa["vsPeakPct"], -5.2, places=1)
        self.assertEqual(pa["latestDeltaEok"], -0.3)

        # Unmatched mixed areas (no exclusiveAreasM2 match, >5m2 spread) -> analyticsComparable=False
        mixed_unmatched = [
            {"date": "2026.12.01", "priceEok": 7.0, "rawAmount": "70,000", "areaM2": 74.7, "floor": "8"},
            {"date": "2026.11.01", "priceEok": 9.5, "rawAmount": "95,000", "areaM2": 101.9, "floor": "12"},
        ]
        pa_mixed = update_prices.compute_price_analytics(
            mixed_unmatched, today=ref, deal_area_matched=True, exclusive_areas_m2=[84.0],
        )
        self.assertFalse(pa_mixed["analyticsComparable"])
        self.assertFalse(pa_mixed["isNewHigh1y"])
        self.assertIsNone(pa_mixed["vsPeakPct"])
        self.assertIsNone(pa_mixed["latestDeltaEok"])

    def test_new_high_strict_tie_and_single_deal_and_sameday_rules(self):
        ref = datetime.date(2026, 12, 30)

        # Flat tie [5.0, 5.0] -> isNewHigh1y=False, vsPeakPct=0.0
        tie_deals = [
            {"date": "2026.12.10", "priceEok": 5.0, "rawAmount": "50,000", "areaM2": 59.9, "floor": "8"},
            {"date": "2026.11.10", "priceEok": 5.0, "rawAmount": "50,000", "areaM2": 59.9, "floor": "4"},
        ]
        pa_tie = update_prices.compute_price_analytics(tie_deals, today=ref, exclusive_areas_m2=[59.0])
        self.assertFalse(pa_tie["isNewHigh1y"])
        self.assertEqual(pa_tie["vsPeakPct"], 0.0)
        self.assertEqual(pa_tie["latestDeltaEok"], 0.0)

        # Strict man-won new high even when both round to 5.0억 (50,020 -> 50,040만원)
        strict_deals = [
            {"date": "2026.12.10", "priceEok": 5.0, "rawAmount": "50,040", "areaM2": 59.9, "floor": "10"},
            {"date": "2026.11.10", "priceEok": 5.0, "rawAmount": "50,020", "areaM2": 59.9, "floor": "7"},
        ]
        pa_new = update_prices.compute_price_analytics(strict_deals, today=ref, exclusive_areas_m2=[59.0])
        self.assertTrue(pa_new["isNewHigh1y"])
        self.assertEqual(pa_new["vsPeakPct"], 0.0)
        self.assertEqual(pa_new["peak1yMan"], 50040)
        self.assertEqual(pa_new["min1yMan"], 50020)
        self.assertEqual(pa_new["latestDeltaMan"], 20)
        self.assertEqual(pa_new["latest1yDate"], "2026.12.10")
        self.assertEqual(pa_new["latest1yAreaM2"], 59.9)

        # Out-of-spec narrow cohort (e.g. ex=[84], deals all 108m2) must NEVER be promoted
        out_of_spec = [
            {"date": "2026.12.10", "priceEok": 9.2, "rawAmount": "92,000", "areaM2": 108.0, "_rawAreaM2": 108.0, "floor": "10"},
            {"date": "2026.11.10", "priceEok": 8.9, "rawAmount": "89,000", "areaM2": 108.0, "_rawAreaM2": 108.0, "floor": "7"},
        ]
        pa_oos = update_prices.compute_price_analytics(out_of_spec, today=ref, exclusive_areas_m2=[84.0])
        self.assertFalse(pa_oos["analyticsComparable"])
        self.assertIsNone(pa_oos["analyticsAreaM2"])
        self.assertFalse(pa_oos["isNewHigh1y"])

        # Pre-rounding boundary check: 87.04m2 > 84 + 3.0 must be excluded even though round(87.04, 1) == 87.0
        boundary_deals = [
            {"date": "2026.12.10", "priceEok": 8.5, "rawAmount": "85,000", "areaM2": 87.0, "_rawAreaM2": 87.04, "floor": "10"},
        ]
        pa_bound = update_prices.compute_price_analytics(boundary_deals, today=ref, exclusive_areas_m2=[84.0])
        self.assertFalse(pa_bound["analyticsComparable"])

        # Cached previous data must never claim current 1y new high
        pa_cached = update_prices.compute_price_analytics(
            strict_deals, today=ref, exclusive_areas_m2=[59.0], used_previous=True,
        )
        self.assertFalse(pa_cached["isNewHigh1y"])

        # Single deal -> peak allowed, comparison metrics None/False
        single_deal = [
            {"date": "2026.12.10", "priceEok": 6.2, "rawAmount": "62,000", "areaM2": 84.9, "floor": "9"},
        ]
        pa_single = update_prices.compute_price_analytics(single_deal, today=ref, exclusive_areas_m2=[84.0])
        self.assertEqual(pa_single["dealCount1y"], 1)
        self.assertEqual(pa_single["peak1yEok"], 6.2)
        self.assertIsNone(pa_single["vsPeakPct"])
        self.assertFalse(pa_single["isNewHigh1y"])
        self.assertIsNone(pa_single["latestDeltaEok"])

        # Multiple distinct prices on same latest date -> order-dependent metrics None
        same_day = [
            {"date": "2026.12.10", "priceEok": 6.5, "rawAmount": "65,000", "areaM2": 84.9, "floor": "15"},
            {"date": "2026.12.10", "priceEok": 6.1, "rawAmount": "61,000", "areaM2": 84.9, "floor": "2"},
            {"date": "2026.11.01", "priceEok": 6.0, "rawAmount": "60,000", "areaM2": 84.9, "floor": "5"},
        ]
        pa_same = update_prices.compute_price_analytics(same_day, today=ref, exclusive_areas_m2=[84.0])
        self.assertIsNone(pa_same["vsPeakPct"])
        self.assertFalse(pa_same["isNewHigh1y"])
        self.assertIsNone(pa_same["latestDeltaEok"])

    def test_explicit_zero_rent_and_jeonse_ratio_rules(self):
        self.assertTrue(update_prices._is_explicit_zero_rent("0"))
        self.assertTrue(update_prices._is_explicit_zero_rent(0))
        self.assertTrue(update_prices._is_explicit_zero_rent("0.0"))
        for bad in (None, "", "-", "null", False, "50", 50, "1e-500", "-1e-500", "0e0"):
            self.assertFalse(update_prices._is_explicit_zero_rent(bad))

        # 1. molit_rent priority (same area, complete window, no >100% clamping)
        r, src, comp = update_prices.compute_jeonse_ratio(
            real_jeonse_avg=4.2, avg_1y_eok=6.0,
            lease_min_eok=4.0, asking_min_eok=6.5,
            asking_adjusted=False, analytics_comparable=True,
            jeonse_area_matched=True, trade_window_complete=True, rent_window_complete=True,
            analytics_area_m2=84.0, jeonse_area_m2=84.0,
        )
        self.assertEqual((r, src, comp), (70.0, "molit_rent", True))

        # 2. >100% is NOT clamped
        r_over, src_over, comp_over = update_prices.compute_jeonse_ratio(
            real_jeonse_avg=5.2, avg_1y_eok=5.0,
            lease_min_eok=None, asking_min_eok=None,
            asking_adjusted=False, analytics_comparable=True,
            jeonse_area_matched=True, trade_window_complete=True, rent_window_complete=True,
            analytics_area_m2=59.0, jeonse_area_m2=59.0,
        )
        self.assertEqual((r_over, src_over, comp_over), (104.0, "molit_rent", True))

        # 3. Cross-area cache mismatch (101m2 sale vs 60m2 cached jeonse) blocks molit_rent
        r_mis, src_mis, comp_mis = update_prices.compute_jeonse_ratio(
            real_jeonse_avg=4.0, avg_1y_eok=10.0,
            lease_min_eok=None, asking_min_eok=None,
            asking_adjusted=False, analytics_comparable=True,
            jeonse_area_matched=True, trade_window_complete=True, rent_window_complete=True,
            analytics_area_m2=101.0, jeonse_area_m2=60.0,
        )
        self.assertEqual((r_mis, src_mis, comp_mis), (None, None, False))

        # 4. Mixed fresh/cached date mismatch blocks molit_rent
        r_date, src_date, comp_date = update_prices.compute_jeonse_ratio(
            real_jeonse_avg=4.0, avg_1y_eok=8.0,
            lease_min_eok=None, asking_min_eok=None,
            asking_adjusted=False, analytics_comparable=True,
            jeonse_area_matched=True, trade_window_complete=True, rent_window_complete=True,
            analytics_area_m2=84.0, jeonse_area_m2=84.0,
            analytics_as_of="2026-12-30", rent_as_of="2026-12-27",
            used_prev_real=False, used_prev_jeonse=True,
        )
        self.assertEqual((r_date, src_date, comp_date), (None, None, False))

        # 5. Fallback to naver_asking ONLY when !askingAdjusted and asking_date_known
        r_nav, src_nav, comp_nav = update_prices.compute_jeonse_ratio(
            real_jeonse_avg=None, avg_1y_eok=6.0,
            lease_min_eok=4.2, asking_min_eok=7.0,
            asking_adjusted=False, asking_date_known=True, analytics_comparable=True,
            jeonse_area_matched=False, trade_window_complete=True, rent_window_complete=False,
        )
        self.assertEqual((r_nav, src_nav, comp_nav), (60.0, "naver_asking", False))

        # 6. Unknown-date cached asking blocks naver_asking fallback
        r_unk, src_unk, comp_unk = update_prices.compute_jeonse_ratio(
            real_jeonse_avg=None, avg_1y_eok=6.0,
            lease_min_eok=4.2, asking_min_eok=7.0,
            asking_adjusted=False, asking_date_known=False, analytics_comparable=True,
            jeonse_area_matched=False, trade_window_complete=True, rent_window_complete=False,
        )
        self.assertEqual((r_unk, src_unk, comp_unk), (None, None, False))

        # 7. askingAdjusted=True blocks naver_asking fallback
        r_adj, src_adj, comp_adj = update_prices.compute_jeonse_ratio(
            real_jeonse_avg=None, avg_1y_eok=6.0,
            lease_min_eok=4.2, asking_min_eok=7.0,
            asking_adjusted=True, analytics_comparable=True,
            jeonse_area_matched=False, trade_window_complete=True, rent_window_complete=False,
        )
        self.assertEqual((r_adj, src_adj, comp_adj), (None, None, False))

    def test_stale_jeonse_not_mixed_into_1y_avg_and_secret_redaction_and_matching_guards(self):
        ref = datetime.date(2026, 12, 30)
        # >365d old jeonse deal must leave realJeonseCount=0 and realJeonseAvgEok=None
        old_j = [
            {"date": "2025.05.16", "priceEok": 2.5, "priceText": "2.5억", "areaM2": 59.9, "_rawAreaM2": 59.9, "floor": "4", "contractType": "신규", "_priceMan": 25000},
        ]
        jsum = update_prices._summarize_jeonse_history(old_j, today=ref, target_analytics_area_m2=59.0)
        self.assertEqual(jsum["realJeonseCount"], 0)
        self.assertIsNone(jsum["realJeonseAvgEok"])
        self.assertIsNone(jsum["realJeonseNewAvgEok"])

        # Short keyword matching must reject 현대 -> 현대2차
        self.assertTrue(update_prices._is_partial_match_allowed("현대", "현대"))
        self.assertFalse(update_prices._is_partial_match_allowed("현대", "현대2차"))
        self.assertFalse(update_prices._is_partial_match_allowed("광교호반베르디움", "광교호반베르디움트라엘"))

        # Secret redaction must strip raw, URL-encoded, and decoded forms
        fake_key = "abc+123/xyz=="
        encoded = "abc%2B123%2Fxyz%3D%3D"
        redacted = update_prices._redact_secret(f"HTTP error key={fake_key} enc={encoded}", fake_key)
        self.assertNotIn(fake_key, redacted)
        self.assertNotIn(encoded, redacted)

    def test_p0_1_p0_4_p1_2_regression_guards(self):
        from unittest.mock import patch

        # P0-1: apt103 must reject close 트라엘 (3m) and pick jibun 1184 (20146183), and duplicate code is blocked
        update_prices._seed_claimed_molit_codes(update_prices.APARTMENT_TARGETS)
        t103 = next(t for t in update_prices.APARTMENT_TARGETS if t["id"] == "apt103")
        mock_danji_res = {
            "danjiList": [
                {"aprpnHsmpCode": "20350121", "aprpnHsmpNm": "광교호반베르디움트라엘", "mnnm": "1229", "la": t103["lat"], "lo": t103["lng"]},
                {"aprpnHsmpCode": "20146183", "aprpnHsmpNm": "광교호반베르디움", "mnnm": "1184", "la": 37.30699, "lo": 127.04375},
            ]
        }
        with patch.object(update_prices, "_molit_web_post_json", return_value=mock_danji_res):
            resolved = update_prices.resolve_molit_code(object(), t103, "2026")
        self.assertEqual(resolved, "20146183")

        # Duplicate code claimed by another target must be rejected
        t_dup = dict(t103, id="apt999", name="광교호반베르디움(1184)")
        with patch.object(update_prices, "_molit_web_post_json", return_value=mock_danji_res):
            resolved_dup = update_prices.resolve_molit_code(object(), t_dup, "2026")
        self.assertIsNone(resolved_dup)

        # P0-4a: error JSON from rt.molit.go.kr must raise RuntimeError (never fetchOk=True 0 deals)
        with patch.object(update_prices, "_molit_web_post_json", return_value={"error": "bad"}):
            with self.assertRaises(RuntimeError):
                update_prices._fetch_molit_web_rows(object(), t103, delng_secd="1", year="2026", molit_code="20146183")

        # P0-4b: complete web 0-deal response must NOT be overwritten by incomplete OpenAPI result
        ref = datetime.date(2026, 12, 30)
        t1 = next(t for t in update_prices.APARTMENT_TARGETS if t["id"] == "apt1")
        empty_complete = update_prices._summarize_deal_history([], fetch_ok=True, window_complete=True, today=ref)
        incomplete_oa = update_prices._summarize_deal_history(
            [{"date": "2026.10.01", "priceEok": 5.0, "priceText": "5억", "rawAmount": "50,000", "areaM2": 59.9, "floor": "5", "dealType": "중개거래"}],
            fetch_ok=False, window_complete=False, failed_months=["202612"], today=ref,
        )
        with patch.object(update_prices, "_get_thread_molit_opener", return_value=object()), \
             patch.object(update_prices, "fetch_molit_transactions", return_value=empty_complete), \
             patch.object(update_prices, "fetch_molit_openapi_fallback", return_value=incomplete_oa), \
             patch.object(update_prices, "fetch_molit_jeonse_transactions", return_value={"fetchOk": True, "rentWindowComplete": True}):
            _, tr, _, _ = update_prices._fetch_single_target_molit(t1, "fake_key", ["202612"], "2026", ref)
        self.assertTrue(tr["fetchOk"])
        self.assertTrue(tr["tradeWindowComplete"])
        self.assertIsNone(tr["latestDeal"])

        # P1-2: 50,020 -> 50,040 man-won new high (both round to 5.0억) must PASS validator via peak1yMan > min1yMan
        from validate_snapshot import _validate_item_analytics_and_rent
        strict_deals = [
            {"date": "2026.12.10", "priceEok": 5.0, "rawAmount": "50,040", "areaM2": 59.9, "floor": "10"},
            {"date": "2026.11.10", "priceEok": 5.0, "rawAmount": "50,020", "areaM2": 59.9, "floor": "7"},
        ]
        pa_man = update_prices.compute_price_analytics(strict_deals, today=ref, exclusive_areas_m2=[59.0])
        self.assertTrue(pa_man["isNewHigh1y"])
        errs, warns = [], []
        _validate_item_analytics_and_rent(
            "apt1",
            {
                "recentDeals": [{"date": "2026.12.10", "priceEok": 5.0, "areaM2": 59.9}],
                "priceAnalytics": pa_man,
                "priceMeta": {"analyticsComparable": True, "analyticsAreaM2": 59.0, "analyticsAsOf": "2026-12-30"},
            },
            {"exclusiveAreasM2": [59]},
            errs,
            warns,
        )
        self.assertEqual(errs, [])

    def test_p0_a_p0_b_p0_c_p1_a_p1_b_p1_c_p1_d_guards(self):
        import io
        from unittest.mock import patch
        from validate_snapshot import _validate_item_analytics_and_rent

        # P0-A: complex number / cha must be required on candidate (reject unnumbered 선경 / 영통마젤란21)
        update_prices._seed_claimed_molit_codes(update_prices.APARTMENT_TARGETS)
        t19 = next(t for t in update_prices.APARTMENT_TARGETS if t["id"] == "apt19")
        mock_19 = {
            "danjiList": [
                {"aprpnHsmpCode": "990001", "aprpnHsmpNm": "선경", "mnnm": "100", "la": t19["lat"], "lo": t19["lng"]},
                {"aprpnHsmpCode": "990002", "aprpnHsmpNm": "선경3차", "mnnm": "101", "la": t19["lat"] + 0.0005, "lo": t19["lng"]},
            ]
        }
        with patch.object(update_prices, "_molit_web_post_json", return_value=mock_19):
            self.assertEqual(update_prices.resolve_molit_code(object(), t19, "2026"), "990002")

        # apt19 with only 선경3차 present must match cleanly
        update_prices._seed_claimed_molit_codes(update_prices.APARTMENT_TARGETS)
        with patch.object(update_prices, "_molit_web_post_json", return_value={"danjiList": [mock_19["danjiList"][1]]}):
            self.assertEqual(update_prices.resolve_molit_code(object(), t19, "2026"), "990002")

        # apt41 with unnumbered 영통마젤란21 vs numbered 영통마젤란21(2단지) must reject unnumbered
        update_prices._seed_claimed_molit_codes(update_prices.APARTMENT_TARGETS)
        t41 = next(t for t in update_prices.APARTMENT_TARGETS if t["id"] == "apt41")
        mock_41 = {
            "danjiList": [
                {"aprpnHsmpCode": "990010", "aprpnHsmpNm": "영통마젤란21", "mnnm": "509", "la": t41["lat"], "lo": t41["lng"]},
                {"aprpnHsmpCode": "990011", "aprpnHsmpNm": "영통마젤란21(2단지)", "mnnm": "509-1", "la": t41["lat"] + 0.0005, "lo": t41["lng"]},
            ]
        }
        with patch.object(update_prices, "_molit_web_post_json", return_value=mock_41):
            self.assertEqual(update_prices.resolve_molit_code(object(), t41, "2026"), "990011")

        # P0-B: corrupted row {"danjiList":[{}]} and unparseable amount/date must raise RuntimeError (both trade and rent)
        bad_trade_rows = [
            [{}],
            [{"cntrctDe": "20261201", "thingAmount": "bad", "prvuseAr": 59.9, "relisDe": "-"}],
            [{"cntrctDe": "bad_date", "thingAmount": "50,000", "prvuseAr": 59.9, "relisDe": "-"}],
        ]
        for bad_rows in bad_trade_rows:
            with patch.object(update_prices, "_molit_web_post_json", return_value={"danjiList": bad_rows}):
                with self.assertRaises(RuntimeError):
                    update_prices._fetch_molit_web_rows(object(), t19, delng_secd="1", year="2026", molit_code="990002")

        bad_rent_rows = [
            [{}],
            [{"cntrctDe": "20261201", "grntyAmount": "bad", "mtRentChrge": "0", "prvuseAr": 59.9}],
            [{"cntrctDe": "20261201", "grntyAmount": "30,000", "mtRentChrge": "bad", "prvuseAr": 59.9}],
        ]
        for bad_rows in bad_rent_rows:
            with patch.object(update_prices, "_molit_web_post_json", return_value={"danjiList": bad_rows}):
                with self.assertRaises(RuntimeError):
                    update_prices._fetch_molit_web_rows(object(), t19, delng_secd="2", year="2026", molit_code="990002")

        # P0-C: secret redaction covers slash-preserving encoding, lowercase %xx, Authorization=Bearer/Basic, and create_molit_opener log
        fake_key = "ab+cd/ef=="
        slash_kept = "ab%2Bcd/ef%3D%3D"
        lower_enc = "ab%2bcd%2fef%3d%3d"
        raw_msg = (
            f"GET https://apis.data.go.kr/x?serviceKey={lower_enc}&a=1 "
            f"Authorization=Bearer SUPERSECRET99 Authorization=Basic BASICSECRET99 "
            f"err={slash_kept} raw={fake_key}"
        )
        redacted = update_prices._redact_secret(raw_msg, fake_key)
        for leaked in (fake_key, slash_kept, lower_enc, "SUPERSECRET99", "BASICSECRET99"):
            self.assertNotIn(leaked, redacted)

        # create_molit_opener must never print raw exception secret text
        captured = io.StringIO()
        update_prices._MOLIT_WEB_GUARD.reset()
        with patch.object(update_prices, "_retry_with_backoff", side_effect=RuntimeError("RAW_LEAK_TOKEN_XYZ")), \
             patch("sys.stdout", captured):
            update_prices.create_molit_opener(strict=False)
        self.assertNotIn("RAW_LEAK_TOKEN_XYZ", captured.getvalue())
        update_prices._MOLIT_WEB_GUARD.reset()

        # P1-A: OpenAPI pagination rejects A->B->A non-consecutive repeat, missing totalCount, changed totalCount, and over-delivery
        def _make_xml(total_str, items_list):
            body = "".join(
                f"<item><umdCd>10700</umdCd><aptNm>{nm}</aptNm><cdealType></cdealType><cdealDay></cdealDay>"
                f"<excluUseAr>59.9</excluUseAr><dealAmount>50,000</dealAmount>"
                f"<dealYear>2026</dealYear><dealMonth>12</dealMonth><dealDay>{day}</dealDay><floor>5</floor><dealingGbn>중개거래</dealingGbn></item>"
                for nm, day in items_list
            )
            tc_tag = f"<totalCount>{total_str}</totalCount>" if total_str is not None else ""
            return f"<response><header><resultCode>000</resultCode><resultMsg>OK</resultMsg></header><body><items>{body}</items>{tc_tag}</body></response>".encode("utf-8")

        # 1) A -> B -> A repeat
        seq_aba = [_make_xml("3", [("A", "01")]), _make_xml("3", [("B", "02")]), _make_xml("3", [("A", "01")])]
        it_aba = iter(seq_aba)
        with patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(next(it_aba))):
            with self.assertRaises(RuntimeError):
                update_prices._fetch_openapi_month_items("41117", "202612", "dummy")

        # 2) totalCount=1 but 2 items returned
        with patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(_make_xml("1", [("A", "01"), ("B", "02")]))):
            with self.assertRaises(RuntimeError):
                update_prices._fetch_openapi_month_items("41117", "202612", "dummy")

        # 3) totalCount changed across pages (2 -> 3)
        seq_chg = [_make_xml("2", [("A", "01")]), _make_xml("3", [("B", "02")])]
        it_chg = iter(seq_chg)
        with patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(next(it_chg))):
            with self.assertRaises(RuntimeError):
                update_prices._fetch_openapi_month_items("41117", "202612", "dummy")

        # 4) missing totalCount
        with patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(_make_xml(None, []))):
            with self.assertRaises(RuntimeError):
                update_prices._fetch_openapi_month_items("41117", "202612", "dummy")

        # P1-B / P1-C / P1-D: validator catches all man-won, range, 365d lower-bound, type, date-mismatch, 0.1%p tamper, and bogus timestamp mutations
        base_apt = {
            "recentDeals": [{"date": "2026.10.30", "priceEok": 5.0, "areaM2": 59.9}],
            "priceAnalytics": {
                "windowMonths": 12, "analyticsComparable": True, "analyticsAreaM2": 59.0,
                "dealCount1y": 5, "latest1yEok": 5.0, "latest1yDate": "2026.10.30", "latest1yAreaM2": 59.9,
                "avg1yEok": 4.72, "min1yEok": 3.9, "min1yMan": 39000, "min1yDate": "2026.09.03",
                "peak1yEok": 5.4, "peak1yMan": 54000, "peak1yDate": "2026.10.19", "peak1yFloor": "14",
                "vsPeakPct": -7.4, "isNewHigh1y": False, "latestDeltaEok": -0.4, "latestDeltaMan": -4000,
                "latestDeltaPct": -7.4, "priorDealDate": "2026.10.19",
                "monthlyTrend": [{"ym": "2026.10", "avgEok": 5.0, "count": 5}],
            },
            "realJeonseCount": 5, "realJeonseAvgEok": 3.48, "jeonseRatioPct": 73.7, "jeonseRatioSource": "molit_rent",
            "askingMinEok": 5.2, "leaseMinEok": 3.5,
            "priceMeta": {
                "dealAreaMatched": True, "analyticsComparable": True, "analyticsAreaM2": 59.0,
                "analyticsAsOf": "2026-12-30", "tradeWindowComplete": True, "rentWindowComplete": True,
                "jeonseAreaMatched": True, "jeonseAreaM2": 59.0, "rentAsOf": "2026-12-30",
            },
        }
        # Baseline must pass cleanly
        errs0, warns0 = [], []
        _validate_item_analytics_and_rent("apt1", json.loads(json.dumps(base_apt)), {"exclusiveAreasM2": [59]}, errs0, warns0)
        self.assertEqual(errs0, [])

        mutations = [
            # 1-deal with latestDeltaMan=100
            lambda a: a["priceAnalytics"].update({"dealCount1y": 1, "vsPeakPct": None, "latestDeltaEok": None, "latestDeltaPct": None, "priorDealDate": None, "latestDeltaMan": 100}),
            # latest1yEok=88 > peak1yEok=5.4
            lambda a: a["priceAnalytics"].update({"latest1yEok": 88.0}),
            # latest1yAreaM2=125 outside 59 +-3
            lambda a: a["priceAnalytics"].update({"latest1yAreaM2": 125.0}),
            # peak1yMan inconsistent with peak1yEok
            lambda a: a["priceAnalytics"].update({"peak1yMan": 940000}),
            # latestDeltaMan inconsistent with latestDeltaEok
            lambda a: a["priceAnalytics"].update({"latestDeltaMan": 10}),
            # peak1yDate outside 365d lower bound
            lambda a: a["priceAnalytics"].update({"peak1yDate": "2020.01.01"}),
            # priceMeta.jeonseAreaM2=[] must NOT raise TypeError
            lambda a: a["priceMeta"].update({"jeonseAreaM2": []}),
            # priceMeta.jeonseAreaM2=None with molit_rent
            lambda a: a["priceMeta"].update({"jeonseAreaM2": None}),
            # fresh rentAsOf mismatch
            lambda a: a["priceMeta"].update({"rentAsOf": "2026-12-29"}),
            # 0.1%p tamper on jeonseRatioPct (73.7 -> 73.8)
            lambda a: a.update({"jeonseRatioPct": 73.8}),
            # bogus askingFetchedAt on cached naver_asking
            lambda a: a.update({
                "jeonseRatioPct": 67.3, "jeonseRatioSource": "naver_asking",
                "priceMeta": {**a["priceMeta"], "usedPreviousAsking": True, "askingFetchedAt": "bogus"},
            }),
        ]
        for idx, mut in enumerate(mutations):
            with self.subTest(mutation=idx):
                item = json.loads(json.dumps(base_apt))
                mut(item)
                e_list, w_list = [], []
                _validate_item_analytics_and_rent("apt1", item, {"exclusiveAreasM2": [59]}, e_list, w_list)
                self.assertGreater(len(e_list), 0, f"mutation {idx} unexpectedly passed")

        # P1-D: repeated cached asking with empty askingFetchedAt must NOT adopt prev_updated_at
        self.assertFalse(update_prices._is_valid_fetched_timestamp("bogus"))
        self.assertFalse(update_prices._is_valid_fetched_timestamp(""))
        self.assertTrue(update_prices._is_valid_fetched_timestamp("2026-12-27 09:00"))
        self.assertTrue(update_prices._is_valid_fetched_timestamp("2026-12-30T19:38:00+09:00"))


if __name__ == "__main__":
    unittest.main()
