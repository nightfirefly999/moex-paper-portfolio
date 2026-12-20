import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import sync_company_dividends as sync


class DividendParserTests(unittest.TestCase):
    def test_sber_ordinary_share_amount_and_record_date(self):
        html = """
        <table>
          <tr><th>Year of payment</th><th>For the year</th><th>Date for determining parties</th>
          <th>Total size</th><th>Ordinary share dividends</th><th>Payment per share</th>
          <th>Par value</th><th>Preferred share dividends</th><th>Payment per share</th><th>Par value</th></tr>
          <tr><td>2026</td><td>2025</td><td>20.07.2026</td><td>850000</td><td>812000</td>
          <td>37,64</td><td>3</td><td>37640</td><td>37,64</td><td>3</td></tr>
        </table>
        """
        events = sync.parse_sber(html)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["value_per_share"], 37.64)
        self.assertEqual(events[0]["record_date"], "2026-07-20")
        self.assertEqual(events[0]["event_stage"], "paid")

    def test_sber_aria_grid_layout(self):
        html = """
        <div role="table">
          <div role="row">
            <div role="columnheader">Year of payment</div><div role="columnheader">For the year</div>
            <div role="columnheader">Date for determining persons</div><div role="columnheader">Total</div>
            <div role="columnheader">Ordinary dividends</div><div role="columnheader">Payment per share</div>
            <div role="columnheader">Par value</div><div role="columnheader">Preferred dividends</div>
            <div role="columnheader">Payment per share</div><div role="columnheader">Par value</div>
          </div>
          <div role="row">
            <div role="cell">2026</div><div role="cell">2025</div><div role="cell">20.07.2026</div>
            <div role="cell">850 172 722 720</div><div role="cell">812 532 722 720</div><div role="cell">37,64</div>
            <div role="cell">3</div><div role="cell">37 640 000 000</div><div role="cell">37,64</div><div role="cell">3</div>
          </div>
        </div>
        """
        events = sync.parse_sber(html)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["value_per_share"], 37.64)
        self.assertEqual(events[0]["record_date"], "2026-07-20")

    def test_sber_official_history_snapshot_fallback(self):
        events = sync.parse_sber("<html><body><main>Issuer page shell</main></body></html>")
        self.assertEqual(len(events), 24)
        by_period = {event["period_label"]: event for event in events}
        self.assertEqual(by_period["2025"]["value_per_share"], 37.64)
        self.assertEqual(by_period["2025"]["record_date"], "2026-07-20")
        self.assertEqual(by_period["2024"]["value_per_share"], 34.84)
        self.assertEqual(by_period["2001"]["value_per_share"], 52.85)
        self.assertNotIn("2021", by_period)  # official history shows a zero-dividend year
        self.assertTrue(all(event["source_url"].startswith("https://www.sberbank.com/") for event in events))

    def test_sber_divs_without_html_table_elements(self):
        # Some issuer builds render table cells as divs without ARIA roles.
        html = """
        <div class="row"><span>Year of payment</span><span>For the year</span><span>Date</span></div>
        <div class="row">
          <span>2026</span><span>2025</span><span>20.07.2026</span><span>850 172 722 720</span>
          <span>812 532 722 720</span><span>37,64</span><span>3</span><span>37 640 000 000</span><span>37,64</span><span>3</span>
        </div>
        """
        events = sync.parse_sber(html)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["value_per_share"], 37.64)
        self.assertEqual(events[0]["record_date"], "2026-07-20")

    def test_lukoil_period_amount_and_record_date(self):
        html = """
        <table>
          <tr><th>Год выплаты</th><th>По результатам</th><th>Дивиденд на 1 акцию, руб.</th>
          <th>Размер объявленных дивидендов</th><th>Дата, на которую определяются лица, имеющие право на получение дивидендов</th></tr>
          <tr><td>2026*</td><td>девяти месяцев 2026 года</td><td>535</td><td>370 683 182 670</td><td>9 декабря 2026 года</td></tr>
          <tr><td> </td><td>Всего</td><td>535</td><td></td><td></td></tr>
        </table>
        """
        events = sync.parse_lukoil(html)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["value_per_share"], 535)
        self.assertEqual(events[0]["record_date"], "2026-12-09")

    def test_yandex_skips_aggregate_year_rows_to_avoid_double_count(self):
        html = """
        <table>
          <tr><th>Период</th><th>Общая сумма дивидендов</th><th>Размер дивиденда на 1 акцию</th></tr>
          <tr><td>2025 год</td><td>72 384 929 470</td><td>190 руб.</td></tr>
          <tr><td>по результатам 1П25</td><td>30 382 454 560</td><td>80 руб.</td></tr>
          <tr><td>по результатам 2025</td><td>42 002 474 910</td><td>110 руб.</td></tr>
          <tr><td>2026 год</td><td></td><td></td></tr>
          <tr><td>по результатам 1П26</td><td>41 758 426 160</td><td>110 руб.</td></tr>
        </table>
        """
        events = sync.parse_yandex(html)
        self.assertEqual(len(events), 3)
        self.assertEqual([event["value_per_share"] for event in events], [80, 110, 110])
        self.assertEqual(events[-1]["declared_date"], "2026-09-09")


    def test_yandex_period_statuses_and_verified_payment_dates(self):
        html = """
        <table>
          <tr><th>Период</th><th>Общая сумма дивидендов</th><th>Размер дивиденда на 1 акцию</th></tr>
          <tr><td>2024 год</td><td>59 332 870 080 руб.</td><td>160 руб.</td></tr>
          <tr><td>по результатам 1П24</td><td>29 222 790 400 руб.</td><td>80 руб.</td></tr>
          <tr><td>по результатам 2024</td><td>30 110 079 680 руб.</td><td>80 руб.</td></tr>
          <tr><td>2025 год</td><td>72 384 929 470</td><td>190 руб.</td></tr>
          <tr><td>по результатам 1П25</td><td>30 382 454 560 руб.</td><td>80 руб.</td></tr>
          <tr><td>по результатам 2025</td><td>42 002 474 910 руб.</td><td>110 руб.</td></tr>
          <tr><td>2026 год</td><td></td><td></td></tr>
          <tr><td>по результатам 1П26</td><td>41 758 426 160 руб.</td><td>110 руб.</td></tr>
        </table>
        """
        events = sync.parse_yandex(html)
        by_period = {event["period_label"].lower(): event for event in events}
        self.assertEqual(len(events), 5)

        h124 = by_period["по результатам 1п24"]
        self.assertEqual(h124["event_stage"], "paid")
        self.assertEqual(h124["payment_date"], "2024-09-20")

        fy2024 = by_period["по результатам 2024"]
        self.assertEqual(fy2024["event_stage"], "paid")
        self.assertEqual(fy2024["payment_date"], "2025-05-16")

        h125 = by_period["по результатам 1п25"]
        self.assertEqual(h125["event_stage"], "paid")
        self.assertEqual(h125["payment_date"], "2025-10-03")

        fy2025 = by_period["по результатам 2025"]
        self.assertEqual(fy2025["event_stage"], "paid")
        self.assertIsNone(fy2025["payment_date"])
        self.assertEqual(fy2025["declared_date"], "2026-04-14")

        h126 = by_period["по результатам 1п26"]
        self.assertEqual(h126["event_stage"], "approved")
        self.assertIsNone(h126["payment_date"])
        self.assertEqual(h126["declared_date"], "2026-09-09")


    def test_gazprom_2025_no_dividend_is_not_a_zero_payout(self):
        html = """
        <html><body>
          <h1>ПАО Газпром</h1>
          <p>Решение общего собрания от 26 июня 2026 года.</p>
          <p>По итогам 2025 года дивиденды по акциям ПАО Газпром не объявлять и не выплачивать.</p>
        </body></html>
        """
        events = sync.parse_gazprom(html)
        self.assertEqual(len(events), 1)
        self.assertIsNone(events[0]["value_per_share"])
        self.assertEqual(events[0]["event_type"], "no_dividend_decision")
        self.assertEqual(events[0]["event_stage"], "not_declared")
        self.assertEqual(events[0]["declared_date"], "2026-06-26")

    def test_tatneft_2025_final_topup_is_partially_paid_for_ordinary_shares(self):
        pages = {
            sync.TATNEFT_2025_PAID_NOTICE: """
              <p>Обыкновенные именные акции. ISIN RU0009033591.</p>
              <p>Отчетный период: 2025 год. Выплате подлежит 11 рублей 61 копейка.</p>
              <p>Дата реестра 15.07.2026. Срок выплаты 19.08.2026.</p>
              <p>98,9 % исполненной обязанности.</p>
            """,
            sync.TATNEFT_6M26_PAID_NOTICE: "<p>stub</p>",
            sync.TATNEFT_9M26_RECOMMENDATION: "<p>stub</p>",
        }
        # The parser requires all three notices; use complete fixtures for the other periods.
        pages[sync.TATNEFT_6M26_PAID_NOTICE] = """
          <p>ISIN RU0009033591. Выплаченные доходы за 6 месяцев 2026 года.</p>
          <p>32 рубля 88 копеек. Дата реестра 13.10.2026. Срок исполнения 27.10.2026. 100 %.</p>
        """
        pages[sync.TATNEFT_9M26_RECOMMENDATION] = """
          <p>Обыкновенные именные акции. ISIN RU0009033591.</p>
          <p>Рекомендация за 9 месяцев 2026 года.</p>
          <p>Дополнительная выплата: 31 рубль 44 копейки. Дата реестра 10 января 2027.</p>
        """
        events = sync.parse_tatneft_notices(pages)
        by_period = {event["period_label"]: event for event in events}
        annual = by_period["2025 год — итоговая доплата"]
        self.assertEqual(annual["value_per_share"], 11.61)
        self.assertEqual(annual["event_stage"], "partially_paid")
        self.assertEqual(annual["record_date"], "2026-07-15")
        self.assertIsNone(annual["payment_date"])
        self.assertEqual(annual["event_type"], "ordinary_share")

    def test_tatneft_6m26_paid_and_9m26_recommended_are_distinct_incremental_events(self):
        pages = {
            sync.TATNEFT_2025_PAID_NOTICE: """
              <p>ISIN RU0009033591, 2025 год, 11 рублей 61 копейка, 15.07.2026, 98,9 %.</p>
            """,
            sync.TATNEFT_6M26_PAID_NOTICE: """
              <p>ISIN RU0009033591. Выплаченные доходы за 6 месяцев 2026 года.</p>
              <p>32 рубля 88 копеек. Дата реестра 13.10.2026. Срок исполнения 27.10.2026. 100 %.</p>
            """,
            sync.TATNEFT_9M26_RECOMMENDATION: """
              <p>Обыкновенные именные акции. ISIN RU0009033591.</p>
              <p>Совет директоров рекомендует по итогам 9 месяцев 2026 года.</p>
              <p>31 рубль 44 копейки. Дата определения лиц 10 января 2027 года.</p>
              <p>Общий размер 64 рубля 32 копейки, включая ранее объявленные 32 рубля 88 копеек.</p>
            """,
        }
        events = sync.parse_tatneft_notices(pages)
        self.assertEqual(len(events), 3)
        by_period = {event["period_label"]: event for event in events}
        six_months = by_period["6 месяцев 2026 года"]
        nine_months = by_period["9 месяцев 2026 года — дополнительный дивиденд"]
        self.assertEqual(six_months["value_per_share"], 32.88)
        self.assertEqual(six_months["event_stage"], "partially_paid")
        self.assertIsNone(six_months["payment_date"])
        self.assertEqual(nine_months["value_per_share"], 31.44)
        self.assertEqual(nine_months["event_stage"], "recommended")
        self.assertEqual(nine_months["record_date"], "2027-01-10")
        self.assertEqual(len({event["event_key"] for event in events}), 3)

    def test_date_and_number_helpers(self):
        self.assertEqual(sync.parse_date("21 января 2027 г."), "2027-01-21")
        self.assertEqual(sync.parse_number("370 683 182 670 руб."), 370683182670)
        self.assertEqual(sync.parse_number("37,64"), 37.64)


if __name__ == "__main__":
    unittest.main()
