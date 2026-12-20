"""Regression tests for the Tatneft AZIPI sources used by v0.12."""

import importlib.util
import io
import pathlib
import unittest
from unittest.mock import patch
import urllib.error

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "sync_company_dividends.py"
spec = importlib.util.spec_from_file_location("sync_company_dividends_v012", SCRIPT)
module = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(module)


class TatneftDividendV012Tests(unittest.TestCase):
    def _pages(self):
        return {
            module.TATNEFT_2025_PAID_NOTICE: """
                <html><body>ISIN RU0009033591. Дивиденды за 2025 год.
                Выплате подлежит 11 рублей 61 копейка. Реестр 15.07.2026.
                Доля исполненной обязанности: 98,9 %.</body></html>
            """,
            module.TATNEFT_6M26_PAID_NOTICE: """
                <html><body>ISIN RU0009033591. Дивиденды за 6 месяцев 2026 года.
                На одну обыкновенную акцию 32 рубля 88 копеек.
                Дата реестра 13.10.2026. Срок исполнения обязанности 18.11.2026.
                Доля исполненной обязанности 99,0 %.</body></html>
            """,
            module.TATNEFT_9M26_RECOMMENDATION: """
                <html><body>ISIN RU0009033591. Дивиденды за 9 месяцев 2026 года.
                На одну обыкновенную акцию 31 рубль 44 копейки.
                Дата реестра 10 января 2027 года.</body></html>
            """,
        }

    def test_extracts_three_ordinary_share_events_with_correct_statuses(self):
        events = module.parse_tatneft_notices(self._pages())
        self.assertEqual(len(events), 3)
        by_period = {event["period_label"]: event for event in events}

        event_2025 = by_period["2025 год — итоговая доплата"]
        self.assertEqual(event_2025["value_per_share"], 11.61)
        self.assertEqual(event_2025["event_stage"], "partially_paid")
        self.assertEqual(event_2025["record_date"], "2026-07-15")
        self.assertIsNone(event_2025["payment_date"])

        event_6m = by_period["6 месяцев 2026 года"]
        self.assertEqual(event_6m["value_per_share"], 32.88)
        self.assertEqual(event_6m["event_stage"], "partially_paid")
        self.assertEqual(event_6m["record_date"], "2026-10-13")
        self.assertIsNone(event_6m["payment_date"])
        self.assertIn("99,0%", event_6m["event_status"])
        self.assertIn("18.11.2026", event_6m["event_status"])
        self.assertIn("4609252", event_6m["source_url"])

        event_9m = by_period["9 месяцев 2026 года — дополнительный дивиденд"]
        self.assertEqual(event_9m["value_per_share"], 31.44)
        self.assertEqual(event_9m["event_stage"], "recommended")
        self.assertEqual(event_9m["record_date"], "2027-01-10")
        self.assertEqual(event_9m["declared_date"], "2026-11-20")
        self.assertIn("4610837", event_9m["source_url"])
        self.assertIn("64,32", event_9m["event_status"])

    def test_rejects_missing_or_mismatched_message(self):
        pages = self._pages()
        pages[module.TATNEFT_6M26_PAID_NOTICE] = "<html><body>unrelated message</body></html>"
        with self.assertRaisesRegex(RuntimeError, "6M26 paid-income notice"):
            module.parse_tatneft_notices(pages)

    def test_http_403_is_not_retried(self):
        error = urllib.error.HTTPError(
            module.TATNEFT_6M26_PAID_NOTICE, 403, "Forbidden", None, io.BytesIO(b"blocked")
        )
        with patch.object(module.urllib.request, "urlopen", side_effect=error) as mocked:
            with patch.object(module.time, "sleep") as sleep_mock:
                with self.assertRaisesRegex(RuntimeError, "Non-retryable HTTP 403"):
                    module.get_page(module.TATNEFT_6M26_PAID_NOTICE)
        mocked.assert_called_once()
        sleep_mock.assert_not_called()

    def test_sber_official_fallback_still_returns_24_events(self):
        events = module.parse_sber("<html><body>no dividend table available</body></html>")
        self.assertEqual(len(events), 24)
        self.assertEqual(events[0]["value_per_share"], 37.64)


if __name__ == "__main__":
    unittest.main()
