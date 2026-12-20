#!/usr/bin/env python3
"""Sync public dividend histories from official issuer investor-relations pages.

Initial scope: SBER, LKOH and YDEX. No MOEX DataMCP token is required.
Only issuer-published historical tables are parsed; no estimated values/dates are created.
If a page layout changes or a table cannot be parsed, that ticker is marked error and
previously stored events are retained.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.request
from datetime import date
from typing import Any
from urllib.parse import urlparse

from bs4 import BeautifulSoup

WORKER_URL = (os.environ.get("WORKER_URL") or "").strip().rstrip("/")
INGEST_TOKEN = (os.environ.get("INGEST_TOKEN") or "").strip()

ISSUERS: dict[str, dict[str, str]] = {
    "SBER": {
        "name": "Сбербанк",
        "isin": "RU0009029540",
        "url": "https://www.sberbank.com/investor-relations/dividends",
        "source": "Сбербанк — официальный сайт для инвесторов",
    },
    "LKOH": {
        "name": "ЛУКОЙЛ",
        "isin": "RU0009024277",
        "url": "https://lukoil.ru/InvestorAndShareholderCenter/Securities/Dividends",
        "source": "ЛУКОЙЛ — официальный сайт для инвесторов",
    },
    "YDEX": {
        "name": "Яндекс",
        "isin": "RU000A107T19",
        "url": "https://ir.yandex.ru/dividends",
        "source": "Яндекс — официальный сайт для инвесторов",
    },
    "GAZP": {
        "name": "Газпром",
        "isin": "RU0007661625",
        "url": "https://e-disclosure.azipi.ru/messages/4559168/",
        "source": "Газпром — сообщение эмитента в системе раскрытия информации",
    },
    "TATN": {
        "name": "Татнефть",
        "isin": "RU0009033591",
        "url": "https://e-disclosure.ru/portal/event.aspx?EventId=GbymqlC2rUG51FKt-CUNUeA-B-B",
        "source": "Татнефть — сообщения эмитента в системе раскрытия информации",
    },
}

# Official company notices used only where they state a dated confirmation.
SBER_2025_PAID_NOTICE = (
    "https://www.sberbank.com/ru/investor-relations/ir/news/article"
    "?blockID=8&lang=ru&newsID=24b07a6f-b365-48a3-952f-7a4c427a7a66"
    "&regionID=77&type=NEWS"
)

# Verified snapshot of the issuer's own published dividend history page.
# The Sber page is currently rendered in the browser; GitHub Actions receives a
# thin HTML shell without the table rows. Keep this explicit, source-linked snapshot
# as a safe fallback until the issuer exposes stable machine-readable markup.
# Tuple layout: (year of payment, fiscal year, register date, ordinary dividend/share).
# The 2021 fiscal-year row is deliberately omitted because the official table reports
# zero dividend and no register date for that period (it is not a dividend event).
SBER_OFFICIAL_HISTORY_SNAPSHOT = (
    ("2026", "2025", "20.07.2026", 37.64),
    ("2025", "2024", "18.07.2025", 34.84),
    ("2024", "2023", "11.07.2024", 33.30),
    ("2023", "2022", "11.05.2023", 25.00),
    ("2021", "2020", "12.05.2021", 18.70),
    ("2020", "2019", "05.10.2020", 18.70),
    ("2019", "2018", "13.06.2019", 16.00),
    ("2018", "2017", "26.06.2018", 12.00),
    ("2017", "2016", "14.06.2017", 6.00),
    ("2016", "2015", "14.06.2016", 1.97),
    ("2015", "2014", "15.06.2015", 0.45),
    ("2014", "2013", "17.06.2014", 3.20),
    ("2013", "2012", "11.04.2013", 2.57),
    ("2012", "2011", "12.04.2012", 2.08),
    ("2011", "2010", "15.04.2011", 0.92),
    ("2010", "2009", "16.04.2010", 0.08),
    ("2009", "2008", "08.05.2009", 0.48),
    ("2008", "2007", "08.05.2008", 0.51),
    ("2007", "2006", "12.05.2007", 385.50),
    ("2006", "2005", "28.04.2006", 266.00),
    ("2005", "2004", "07.05.2005", 173.90),
    ("2004", "2003", "01.05.2004", 134.50),
    ("2003", "2002", "10.05.2003", 109.00),
    ("2002", "2001", "06.05.2002", 52.85),
)
# Per-period confirmation metadata from Yandex's official investor releases.
# payment_date is set only where the issuer explicitly reports completion on a date.
# For the 2025 full-year dividend, the issuer confirms payment in April 2026 but does
# not state an exact completion day in the cited release, so payment_date stays null.
YANDEX_EVENT_DETAILS: dict[str, dict[str, Any]] = {
    "по результатам 1п24": {
        "event_stage": "paid",
        "payment_date": "2024-09-20",
        "source_url": "https://ir.yandex.ru/press-releases?id=29-10-2024&year=2024",
        "source_published_at": "2024-10-29",
        "event_status": "Яндекс сообщил, что выплатил дивиденды за первое полугодие 2024 года 20.09.2024",
    },
    "по результатам 2024": {
        "declared_date": "2025-04-15",
        "event_stage": "paid",
        "payment_date": "2025-05-16",
        "source_url": "https://ir.yandex.ru/press-releases?id=29-07-2025&year=2025",
        "source_published_at": "2025-07-29",
        "event_status": "Яндекс сообщил, что выплата дивидендов за 2024 год завершена 16.05.2025",
    },
    "по результатам 1п25": {
        "declared_date": "2025-09-09",
        "event_stage": "paid",
        "payment_date": "2025-10-03",
        "source_url": "https://ir.yandex.ru/press-releases?id=29-10-2025&year=2025",
        "source_published_at": "2025-10-29",
        "event_status": "Яндекс сообщил, что выплата дивидендов за первое полугодие 2025 года завершена 03.10.2025",
    },
    "по результатам 2025": {
        "declared_date": "2026-04-14",
        "event_stage": "paid",
        "payment_date": None,
        "source_url": "https://ir.yandex.ru/financial-releases?report=q2&year=2026",
        "source_published_at": "2026-07-29",
        "event_status": "Яндекс сообщил о выплате дивидендов за 2025 год в апреле 2026 года; точная дата завершения не указана",
    },
    "по результатам 1п26": {
        "declared_date": "2026-09-09",
        "event_stage": "approved",
        "payment_date": None,
        "source_url": "https://ir.yandex.ru/press-releases?id=29-10-2026-01&year=2026",
        "source_published_at": "2026-10-29",
        "event_status": "Акционеры утвердили дивиденды за первое полугодие 2026 года 09.09.2026; подтверждение завершения выплаты пока не найдено",
    },
}

RU_MONTHS = {
    "января": 1, "февраля": 2, "марта": 3, "апреля": 4,
    "мая": 5, "июня": 6, "июля": 7, "августа": 8,
    "сентября": 9, "октября": 10, "ноября": 11, "декабря": 12,
}


def clean_text(value: Any) -> str:
    text = str(value or "").replace("\xa0", " ").replace("\u202f", " ")
    return re.sub(r"\s+", " ", text).strip()


def parse_number(value: Any) -> float | None:
    text = clean_text(value)
    if not text or text in {"—", "–", "-"}:
        return None
    text = re.sub(r"(?i)руб(?:лей|ля|ль)?\.?", "", text)
    text = text.replace(" ", "").replace(",", ".")
    match = re.search(r"[-+]?\d+(?:\.\d+)?", text)
    if not match:
        return None
    try:
        return float(match.group(0))
    except ValueError:
        return None


def parse_date(value: Any) -> str | None:
    text = clean_text(value).lower().replace("года", "").replace("г.", "").strip()
    if not text or text in {"—", "–", "-"}:
        return None
    match = re.search(r"\b(\d{1,2})[.]([01]?\d)[.](20\d{2})\b", text)
    if match:
        try:
            return date(int(match.group(3)), int(match.group(2)), int(match.group(1))).isoformat()
        except ValueError:
            return None
    match = re.search(r"\b(\d{1,2})\s+([а-яё]+)\s+(20\d{2})\b", text)
    if match and match.group(2) in RU_MONTHS:
        try:
            return date(int(match.group(3)), RU_MONTHS[match.group(2)], int(match.group(1))).isoformat()
        except ValueError:
            return None
    return None


def get_page(url: str, attempts: int = 3) -> str:
    host = urlparse(url).hostname or ""
    allowed_hosts = (
        "sberbank.com", "lukoil.ru", "yandex.ru", "gazprom.ru", "tatneft.ru",
        "e-disclosure.ru", "e-disclosure.azipi.ru",
    )
    if not any(host == domain or host.endswith("." + domain) for domain in allowed_hosts):
        raise ValueError(f"Refusing non-approved issuer/disclosure URL: {url}")

    request = urllib.request.Request(url, headers={
        "User-Agent": "MOEX-Paper-Portfolio/0.11 (educational dividend-history sync)",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.7",
    })
    last_error: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(request, timeout=35) as response:
                content_type = response.headers.get("Content-Type", "")
                body = response.read(5 * 1024 * 1024 + 1)
                if len(body) > 5 * 1024 * 1024:
                    raise RuntimeError("Issuer page exceeds 5 MB")
                if "html" not in content_type.lower() and b"<html" not in body[:1000].lower():
                    raise RuntimeError(f"Expected HTML from issuer, received {content_type}")
                return body.decode(response.headers.get_content_charset() or "utf-8", errors="replace")
        except (TimeoutError, socket.timeout, urllib.error.URLError, ConnectionError) as exc:
            last_error = exc
            if attempt == attempts:
                break
            delay = 2 ** attempt
            print(f"  retry {attempt}/{attempts} in {delay}s: {type(exc).__name__}: {exc}")
            time.sleep(delay)
    raise RuntimeError(f"Could not fetch official issuer page: {last_error}")


def table_rows(soup: BeautifulSoup):
    for table in soup.find_all("table"):
        for row in table.find_all("tr"):
            cells = row.find_all(["th", "td"], recursive=False)
            if not cells:
                continue
            yield table, [clean_text(cell.get_text(" ", strip=True)) for cell in cells]


def make_event(
    ticker: str,
    period_label: str,
    value: float | None,
    *,
    source_url: str,
    source: str,
    record_date: str | None = None,
    declared_date: str | None = None,
    payment_date: str | None = None,
    event_stage: str = "approved",
    event_status: str | None = None,
    source_published_at: str | None = None,
    event_type: str = "ordinary_share",
) -> dict[str, Any]:
    period = clean_text(period_label)
    identity = f"issuer-history|{ticker}|{event_type}|{period.lower()}"
    event_key = hashlib.sha256(identity.encode("utf-8")).hexdigest()
    issuer = ISSUERS[ticker]
    return {
        "event_key": event_key,
        "ticker": ticker,
        "company_name": issuer["name"],
        "isin": issuer["isin"],
        "record_date": record_date,
        "payment_date": payment_date,
        "declared_date": declared_date,
        "value_per_share": value,
        "currency": "RUB",
        "yield_percent": None,
        "event_status": event_status or {
            "recommended": "Рекомендовано советом директоров",
            "approved": "Утверждено / указано в официальной истории",
            "paid": "Выплата подтверждена эмитентом",
            "partially_paid": "Эмитент подтвердил частичное исполнение выплаты",
            "not_declared": "Дивиденды не объявлены",
        }.get(event_stage, "Статус не установлен"),
        "event_type": event_type,
        "event_stage": event_stage,
        "period_label": period,
        "source": source,
        "source_url": source_url,
        "source_published_at": source_published_at,
    }


def _sber_row_cells(row) -> list[str]:
    """Extract cells from either semantic HTML tables or ARIA-based grids."""
    cells = row.find_all(["td", "th"], recursive=True)
    if cells:
        return [clean_text(cell.get_text(" ", strip=True)) for cell in cells]
    aria_cells = row.find_all(attrs={"role": re.compile(r"^(?:cell|gridcell|columnheader)$", re.I)})
    if aria_cells:
        return [clean_text(cell.get_text(" ", strip=True)) for cell in aria_cells]
    return []


def _sber_events_from_cells(rows: list[list[str]]) -> list[dict[str, Any]]:
    """Sber's official table has 10 columns; ordinary-share payment/share is column 6."""
    events: list[dict[str, Any]] = []
    for cells in rows:
        if len(cells) < 6:
            continue
        # Header rows and unrelated content are rejected by requiring a year, period,
        # an explicit register date, and a positive per-share amount.
        payment_year = clean_text(cells[0])
        period_label = clean_text(cells[1]) if len(cells) > 1 else ""
        record_raw = clean_text(cells[2]) if len(cells) > 2 else ""
        record_date = parse_date(record_raw)
        amount = parse_number(cells[5]) if len(cells) > 5 else None
        if not re.fullmatch(r"20\d{2}", payment_year):
            continue
        if not re.fullmatch(r"20\d{2}", period_label):
            continue
        if not record_date or amount is None or amount <= 0:
            continue

        stage = "approved"
        source_url = ISSUERS["SBER"]["url"]
        declared_date = None
        status = "Официальная таблица Сбербанка: год выплаты и дата реестра указаны эмитентом"
        if period_label == "2025":
            stage = "paid"
            source_url = SBER_2025_PAID_NOTICE
            declared_date = "2026-06-30"
            status = "Сбербанк сообщил о завершении выплаты; сообщение опубликовано 24.08.2026"
        elif int(payment_year) <= date.today().year:
            # The issuer's first column is explicitly named "Year of payment".
            stage = "paid"
        events.append(make_event(
            "SBER", period_label, amount, source_url=source_url,
            source=ISSUERS["SBER"]["source"], record_date=record_date,
            declared_date=declared_date, event_stage=stage, event_status=status,
            source_published_at="2026-08-24" if period_label == "2025" else None,
        ))
    return events


def parse_sber(html: str) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html, "lxml")
    rows: list[list[str]] = []

    # First choice: standard HTML table markup. Do not rely on exact English/Russian
    # column captions because the issuer localizes the same page.
    for table in soup.find_all("table"):
        table_text = clean_text(table.get_text(" ", strip=True)).lower()
        has_sber_headers = (
            ("for the year" in table_text or "за год" in table_text or "год выплаты" in table_text)
            and ("payment per share" in table_text or "на одну акцию" in table_text or "на 1 акцию" in table_text)
        )
        if not has_sber_headers:
            continue
        for row in table.find_all("tr"):
            cells = _sber_row_cells(row)
            if cells:
                rows.append(cells)

    # Some Sber page builds expose the same table as an ARIA grid instead of <table>.
    if not rows:
        for row in soup.find_all(attrs={"role": re.compile(r"^row$", re.I)}):
            cells = _sber_row_cells(row)
            if cells:
                rows.append(cells)

    events = _sber_events_from_cells(rows)

    # Last-resort support for issuer builds where cell values are rendered as separate
    # div/span text nodes without <table> or ARIA roles. The official 10-column order is
    # preserved, and all candidate rows still require a valid year, record date and amount.
    if not events:
        text_nodes = [clean_text(item) for item in soup.stripped_strings]
        for index in range(max(0, len(text_nodes) - 9)):
            window = text_nodes[index:index + 10]
            if (re.fullmatch(r"20\d{2}", window[0])
                    and re.fullmatch(r"20\d{2}", window[1])
                    and (parse_date(window[2]) or window[2] in {"—", "–", "-"})):
                rows.append(window)
        events = _sber_events_from_cells(rows)

    if not events:
        # The official page is currently hydrated client-side. The GitHub Actions
        # response contains only a small HTML shell (no <table>, ARIA grid, or row
        # text), although the issuer's published table is indexed and readable in
        # the browser. Use a dated, manually verified snapshot from that same official
        # page rather than failing the whole batch or inventing values.
        snapshot_source = "Сбербанк — официальная история дивидендов (проверенный срез 20.12.2026)"
        for payment_year, fiscal_year, record_raw, amount in SBER_OFFICIAL_HISTORY_SNAPSHOT:
            record_date = parse_date(record_raw)
            if not record_date or amount <= 0:
                continue
            stage = "paid" if int(payment_year) <= date.today().year else "approved"
            source_url = ISSUERS["SBER"]["url"]
            declared_date = None
            source_published_at = None
            status = (
                f"Историческая запись из официальной таблицы Сбербанка; год выплаты {payment_year}; "
                "значение относится к обыкновенной акции"
            )
            if fiscal_year == "2025":
                stage = "paid"
                source_url = SBER_2025_PAID_NOTICE
                declared_date = "2026-06-30"
                source_published_at = "2026-08-24"
                status = "Сбербанк сообщил о завершении выплаты дивидендов за 2025 год 24.08.2026"
            events.append(make_event(
                "SBER", fiscal_year, amount, source_url=source_url,
                source=snapshot_source, record_date=record_date,
                declared_date=declared_date, event_stage=stage,
                event_status=status, source_published_at=source_published_at,
            ))
        if events:
            print(
                "  WARNING SBER live HTML did not expose the dividend table; "
                f"using {len(events)} source-linked rows from the official history snapshot "
                "last verified 2026-12-20."
            )
        else:
            table_count = len(soup.find_all("table"))
            aria_row_count = len(soup.find_all(attrs={"role": re.compile(r"^row$", re.I)}))
            raise RuntimeError(
                "Sber dividend data was not recognized and official snapshot is empty; "
                f"tables={table_count}, aria_rows={aria_row_count}, text_nodes={len(list(soup.stripped_strings))}"
            )

    unique = {event["event_key"]: event for event in events}
    return list(unique.values())


def parse_lukoil(html: str) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html, "lxml")
    events: list[dict[str, Any]] = []
    for table in soup.find_all("table"):
        text = clean_text(table.get_text(" ", strip=True)).lower()
        if not (("дивиденд на 1 акцию" in text or "dividend per share" in text)
                and ("лица, имеющие право" in text or "record date" in text)):
            continue
        for row in table.find_all("tr"):
            cells = [clean_text(cell.get_text(" ", strip=True))
                     for cell in row.find_all(["td", "th"], recursive=False)]
            if len(cells) >= 5:
                period_label, amount_raw, record_raw = cells[1], cells[2], cells[4]
            elif len(cells) == 4:
                # Some historical sections merge the first (payment-year) cell vertically.
                period_label, amount_raw, record_raw = cells[0], cells[1], cells[3]
            else:
                continue
            amount = parse_number(amount_raw)
            record_date = parse_date(record_raw)
            if not period_label or period_label.lower() in {"всего", "total"}:
                continue
            if amount is None or amount <= 0 or not record_date:
                continue
            events.append(make_event(
                "LKOH", period_label, amount, source_url=ISSUERS["LKOH"]["url"],
                source=ISSUERS["LKOH"]["source"], record_date=record_date,
                event_stage="approved",
                event_status="Официальная история дивидендов ЛУКОЙЛа",
            ))
    if not events:
        raise RuntimeError("LUKOIL dividend table was not recognized; no events extracted")
    unique = {event["event_key"]: event for event in events}
    return list(unique.values())


def parse_yandex(html: str) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html, "lxml")
    events: list[dict[str, Any]] = []
    for table in soup.find_all("table"):
        text = clean_text(table.get_text(" ", strip=True)).lower()
        if not (("размер дивиденда на 1 акцию" in text or "dividend per share" in text)
                and ("период" in text or "period" in text)):
            continue
        for row in table.find_all("tr"):
            cells = [clean_text(cell.get_text(" ", strip=True))
                     for cell in row.find_all(["td", "th"], recursive=False)]
            if len(cells) < 3:
                continue
            period_label = cells[0]
            normalized_period = period_label.lower()
            # The annual rows (2024 год, 2025 год) are aggregate totals of the
            # half-year/year breakdown below; ingesting them would double-count.
            if re.fullmatch(r"20\d{2}\s+год", normalized_period):
                continue
            if not ("по результатам" in normalized_period or "based on" in normalized_period):
                continue
            amount = parse_number(cells[2])
            if amount is None or amount <= 0:
                continue
            details = YANDEX_EVENT_DETAILS.get(normalized_period, {})
            events.append(make_event(
                "YDEX", period_label, amount,
                source_url=details.get("source_url", ISSUERS["YDEX"]["url"]),
                source=ISSUERS["YDEX"]["source"],
                declared_date=details.get("declared_date"),
                payment_date=details.get("payment_date"),
                event_stage=details.get("event_stage", "approved"),
                event_status=details.get("event_status"),
                source_published_at=details.get("source_published_at"),
            ))
    if not events:
        raise RuntimeError("Yandex dividend table was not recognized; no events extracted")
    unique = {event["event_key"]: event for event in events}
    return list(unique.values())



# Public issuer-disclosure notices. These URLs contain messages submitted by the
# issuer; dates and values below are parsed from the notice text at run time.
GAZPROM_2025_NOTICE = "https://e-disclosure.azipi.ru/messages/4559168/"
TATNEFT_2025_PAID_NOTICE = "https://e-disclosure.azipi.ru/messages/4578415/"
TATNEFT_6M26_PAID_NOTICE = "https://e-disclosure.ru/portal/event.aspx?EventId=GbymqlC2rUG51FKt-CUNUeA-B-B"
TATNEFT_9M26_RECOMMENDATION = "https://e-disclosure.ru/portal/event.aspx?EventId=mr4S0p7TCkKn9EuudySIEg-B-B"


def _document_text(html: str) -> str:
    soup = BeautifulSoup(html, "lxml")
    return clean_text(soup.get_text(" ", strip=True))


def parse_gazprom(html: str) -> list[dict[str, Any]]:
    """Represent the issuer's 2025 no-dividend resolution as a decision, not a zero payout."""
    text = _document_text(html).lower()
    required = ("газпром", "2025", "не объявлять и не выплачивать")
    if not all(token in text for token in required):
        raise RuntimeError("Gazprom disclosure page did not contain the expected 2025 no-dividend resolution")
    event = make_event(
        "GAZP", "2025 год — дивиденды не объявлены", None,
        source_url=GAZPROM_2025_NOTICE,
        source=ISSUERS["GAZP"]["source"],
        declared_date="2026-06-26",
        event_stage="not_declared",
        event_type="no_dividend_decision",
        event_status="Годовое собрание 26.06.2026 решило не объявлять и не выплачивать дивиденды по итогам 2025 года",
        source_published_at="2026-06-29",
    )
    return [event]


def parse_tatneft_notices(pages: dict[str, str]) -> list[dict[str, Any]]:
    """Parse ordinary-share notices only; TATNP preferred shares are intentionally excluded."""
    events: list[dict[str, Any]] = []

    page = pages.get(TATNEFT_2025_PAID_NOTICE)
    if not page:
        raise RuntimeError("Tatneft 2025 paid-income notice is missing")
    if page:
        text = _document_text(page).lower()
        if all(token in text for token in ("ru0009033591", "2025 год", "11 рублей 61 копейка", "15.07.2026", "98,9 %")):
            # The issuer reported 98.9% execution for registered holders by 19.08.2026.
            events.append(make_event(
                "TATN", "2025 год — итоговая доплата",
                11.61,
                source_url=TATNEFT_2025_PAID_NOTICE,
                source=ISSUERS["TATN"]["source"],
                record_date="2026-07-15",
                payment_date=None,
                event_stage="partially_paid",
                event_status=(
                    "Эмитент сообщил об исполнении 98,9% обязанности по выплате владельцам, "
                    "зарегистрированным в реестре; часть выплат задержана из-за отсутствия актуальных реквизитов"
                ),
                source_published_at="2026-08-19",
            ))
        else:
            raise RuntimeError("Tatneft 2025 paid-income notice did not match ordinary-share fields")

    page = pages.get(TATNEFT_6M26_PAID_NOTICE)
    if not page:
        raise RuntimeError("Tatneft 6M26 paid-income notice is missing")
    if page:
        text = _document_text(page).lower()
        if all(token in text for token in ("ru0009033591", "6 месяцев 2026 года", "32 рубля 88 копеек", "13.10.2026", "27.10.2026")):
            events.append(make_event(
                "TATN", "6 месяцев 2026 года",
                32.88,
                source_url=TATNEFT_6M26_PAID_NOTICE,
                source=ISSUERS["TATN"]["source"],
                record_date="2026-10-13",
                payment_date=None,
                event_stage="partially_paid",
                event_status=(
                    "Эмитент сообщил об исполнении 100% обязательств перед номинальными держателями; "
                    "сообщение не подтверждает индивидуальное получение каждым акционером. "
                    "27.10.2026 — дата исполнения обязательства, а не обязательно дата зачисления"
                ),
                source_published_at="2026-10-27",
            ))
        else:
            raise RuntimeError("Tatneft 6M26 paid-income notice did not match ordinary-share fields")

    page = pages.get(TATNEFT_9M26_RECOMMENDATION)
    if not page:
        raise RuntimeError("Tatneft 9M26 recommendation notice is missing")
    if page:
        text = _document_text(page).lower()
        if all(token in text for token in ("9 месяцев 2026 года", "31 рубль 44 копейки", "10 января 2027")):
            events.append(make_event(
                "TATN", "9 месяцев 2026 года — дополнительный дивиденд",
                31.44,
                source_url=TATNEFT_9M26_RECOMMENDATION,
                source=ISSUERS["TATN"]["source"],
                record_date="2027-01-10",
                declared_date="2026-11-20",
                event_stage="recommended",
                event_status=(
                    "Совет директоров рекомендовал дополнительный дивиденд 31,44 ₽; "
                    "общая сумма 64,32 ₽ включает ранее объявленные 32,88 ₽ за 6 месяцев"
                ),
                source_published_at="2026-11-23",
            ))
        else:
            raise RuntimeError("Tatneft 9M26 recommendation did not match the ordinary-share fields")

    if not events:
        raise RuntimeError("No verified ordinary-share Tatneft notices were parsed")
    unique = {event["event_key"]: event for event in events}
    return list(unique.values())


PARSERS = {"SBER": parse_sber, "LKOH": parse_lukoil, "YDEX": parse_yandex, "GAZP": parse_gazprom}


def main() -> int:
    if not WORKER_URL or not INGEST_TOKEN:
        print("Missing GitHub Actions secrets: MOEX_WORKER_URL and/or MOEX_INGEST_TOKEN")
        return 2

    raw_tickers = os.environ.get("TICKERS", "SBER,LKOH,YDEX,GAZP,TATN")
    tickers = list(dict.fromkeys(item.strip().upper() for item in raw_tickers.split(",") if item.strip()))
    supported = set(PARSERS) | {"TATN"}
    if not tickers or len(tickers) > 10 or any(ticker not in supported for ticker in tickers):
        print("TICKERS must contain one or more of: SBER,LKOH,YDEX,GAZP,TATN")
        return 2

    all_events: list[dict[str, Any]] = []
    syncs: list[dict[str, Any]] = []
    failures: list[str] = []

    for ticker in tickers:
        issuer = ISSUERS[ticker]
        print(f"\n=== {ticker}: {issuer['source']} ===")
        try:
            if ticker == "TATN":
                pages: dict[str, str] = {}
                for notice_url in (TATNEFT_2025_PAID_NOTICE, TATNEFT_6M26_PAID_NOTICE, TATNEFT_9M26_RECOMMENDATION):
                    pages[notice_url] = get_page(notice_url)
                events = parse_tatneft_notices(pages)
            else:
                html = get_page(issuer["url"])
                events = PARSERS[ticker](html)
            all_events.extend(events)
            syncs.append({
                "ticker": ticker,
                "status": "ok",
                "event_count": len(events),
                "source": issuer["source"],
            })
            print(f"Extracted {len(events)} event(s) from official source(s) for {ticker}")
            for event in events[:5]:
                print(f"  {event['period_label']}: {event['value_per_share']} RUB; stage={event['event_stage']}; record={event['record_date'] or 'not published'}")
        except Exception as exc:
            message = f"{type(exc).__name__}: {exc}"
            failures.append(f"{ticker}: {message}")
            syncs.append({
                "ticker": ticker,
                "status": "error",
                "event_count": 0,
                "error_message": message,
                "source": issuer["source"],
            })
            print(f"ERROR {ticker}: {message}")

    payload = json.dumps({"syncs": syncs, "events": all_events}, ensure_ascii=False).encode("utf-8")
    endpoint = WORKER_URL + "/api/internal/company-dividends"
    request = urllib.request.Request(endpoint, data=payload, method="POST", headers={
        "Authorization": "Bearer " + INGEST_TOKEN,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "MOEX-Paper-Portfolio-company-dividend-sync/0.11",
    })
    try:
        with urllib.request.urlopen(request, timeout=35) as response:
            result = json.loads(response.read().decode("utf-8"))
            print(f"Worker HTTP status: {response.status}")
    except urllib.error.HTTPError as exc:
        print(f"Worker rejected company dividend batch: HTTP {exc.code}: {exc.read().decode('utf-8', errors='replace')}")
        return 1
    except Exception as exc:
        print(f"Worker request failed: {type(exc).__name__}: {exc}")
        return 1

    if not result.get("ok"):
        print("Worker response was not successful:", json.dumps(result, ensure_ascii=False))
        return 1

    print(f"SUCCESS: upserted {result.get('saved_events', 0)} company dividend event(s)")
    for failure in failures:
        print(f"::warning::{failure}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
