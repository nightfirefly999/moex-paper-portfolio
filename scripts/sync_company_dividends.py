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
}

# Official company notices used only where they state a dated confirmation.
SBER_2025_PAID_NOTICE = (
    "https://www.sberbank.ru/ru/sberpress/vazhnoe/article"
    "?newsID=24b07a6f-b365-48a3-952f-7a4c427a7a66"
    "&blockID=8a5ea25e-318c-4d17-a60d-e806c4b0bc07&regionID=78&lang=ru&type=NEWS"
)
YANDEX_APPROVAL_DATES = {
    "по результатам 2025": "2026-04-14",
    "по результатам 1п26": "2026-09-09",
}
YANDEX_2025_PAID_NOTICE = "https://ir.yandex.ru/financial-releases?report=q2&year=2026"
YANDEX_1H26_APPROVAL_NOTICE = "https://ir.yandex.ru/press-releases?id=29-10-2026-01&year=2026"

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
    if not (host == "sberbank.com" or host.endswith(".sberbank.com")
            or host == "lukoil.ru" or host.endswith(".lukoil.ru")
            or host == "yandex.ru" or host.endswith(".yandex.ru")):
        raise ValueError(f"Refusing non-issuer URL: {url}")

    request = urllib.request.Request(url, headers={
        "User-Agent": "MOEX-Paper-Portfolio/0.7 (educational dividend-history sync)",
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
    value: float,
    *,
    source_url: str,
    source: str,
    record_date: str | None = None,
    declared_date: str | None = None,
    payment_date: str | None = None,
    event_stage: str = "approved",
    event_status: str | None = None,
    source_published_at: str | None = None,
) -> dict[str, Any]:
    period = clean_text(period_label)
    identity = f"issuer-history|{ticker}|ordinary|{period.lower()}"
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
        }.get(event_stage, "Статус не установлен"),
        "event_type": "ordinary_share",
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
        table_count = len(soup.find_all("table"))
        aria_row_count = len(soup.find_all(attrs={"role": re.compile(r"^row$", re.I)}))
        raise RuntimeError(
            "Sber dividend data was not recognized; "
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
            declared_date = YANDEX_APPROVAL_DATES.get(normalized_period)
            stage = "paid" if normalized_period == "по результатам 2025" else "approved"
            status = "Выплата подтверждена в апреле 2026 года" if stage == "paid" else None
            source_url = ISSUERS["YDEX"]["url"]
            if normalized_period == "по результатам 2025":
                source_url = YANDEX_2025_PAID_NOTICE
            elif normalized_period == "по результатам 1п26":
                source_url = YANDEX_1H26_APPROVAL_NOTICE
            events.append(make_event(
                "YDEX", period_label, amount, source_url=source_url,
                source=ISSUERS["YDEX"]["source"], declared_date=declared_date,
                event_stage=stage, event_status=status,
            ))
    if not events:
        raise RuntimeError("Yandex dividend table was not recognized; no events extracted")
    unique = {event["event_key"]: event for event in events}
    return list(unique.values())


PARSERS = {"SBER": parse_sber, "LKOH": parse_lukoil, "YDEX": parse_yandex}


def main() -> int:
    if not WORKER_URL or not INGEST_TOKEN:
        print("Missing GitHub Actions secrets: MOEX_WORKER_URL and/or MOEX_INGEST_TOKEN")
        return 2

    raw_tickers = os.environ.get("TICKERS", "SBER,LKOH,YDEX")
    tickers = list(dict.fromkeys(item.strip().upper() for item in raw_tickers.split(",") if item.strip()))
    if not tickers or len(tickers) > 10 or any(ticker not in PARSERS for ticker in tickers):
        print("TICKERS must contain one or more of: SBER,LKOH,YDEX")
        return 2

    all_events: list[dict[str, Any]] = []
    syncs: list[dict[str, Any]] = []
    failures: list[str] = []

    for ticker in tickers:
        issuer = ISSUERS[ticker]
        print(f"\n=== {ticker}: {issuer['source']} ===")
        try:
            html = get_page(issuer["url"])
            events = PARSERS[ticker](html)
            all_events.extend(events)
            syncs.append({
                "ticker": ticker,
                "status": "ok",
                "event_count": len(events),
                "source": issuer["source"],
            })
            print(f"Extracted {len(events)} event(s) from {issuer['url']}")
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
        "User-Agent": "MOEX-Paper-Portfolio-company-dividend-sync/0.7",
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
