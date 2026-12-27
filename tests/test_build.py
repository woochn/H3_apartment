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


if __name__ == "__main__":
    unittest.main()
